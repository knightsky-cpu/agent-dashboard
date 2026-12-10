package device

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/json"
	"errors"
	"io"
	"sort"
	"time"

	"agentdashboard/terminal/gateway/internal/webauthn"
)

// Durable state (pass W7): devices with their passkeys and keys, device-ID
// tombstones and the kill switch. Sessions, grants, challenges and pairing codes
// are never saved; after a restart a paired device signs in again with its own
// credential. Version 1 is strict: unknown fields, bad keys, bad labels and
// duplicates refuse the whole file, so a damaged file never half-loads.

type savedState struct {
	Version int           `json:"version"`
	Killed  bool          `json:"killed"`
	UsedIDs []string      `json:"usedIds"`
	Devices []savedDevice `json:"devices"`
}
type savedDevice struct {
	ID         string         `json:"id"`
	Label      string         `json:"label"`
	IssuerID   string         `json:"issuerId"`
	Created    time.Time      `json:"created"`
	Revoked    bool           `json:"revoked"`
	Passkeys   []savedPasskey `json:"passkeys"`
	DeviceKeys [][]byte       `json:"deviceKeys"`
}
type savedPasskey struct {
	ID             []byte `json:"id"`
	PublicKey      []byte `json:"publicKey"`
	SignCount      uint32 `json:"signCount"`
	BackupEligible bool   `json:"backupEligible"`
	BackedUp       bool   `json:"backedUp"`
}

func marshalKey(k *ecdsa.PublicKey) []byte { return elliptic.Marshal(elliptic.P256(), k.X, k.Y) }

// encodeState is deterministic, so an unchanged state gives the same bytes.
func encodeState(devices map[string]*Device, used map[string]bool, killed bool) []byte {
	out := savedState{Version: 1, Killed: killed, UsedIDs: []string{}, Devices: []savedDevice{}}
	for id := range used {
		out.UsedIDs = append(out.UsedIDs, id)
	}
	sort.Strings(out.UsedIDs)
	for _, d := range devices {
		sd := savedDevice{ID: d.ID, Label: d.Label, IssuerID: d.IssuerID, Created: d.Created.UTC(), Revoked: d.Revoked, Passkeys: []savedPasskey{}, DeviceKeys: [][]byte{}}
		for _, c := range d.Passkeys {
			sd.Passkeys = append(sd.Passkeys, savedPasskey{c.ID, marshalKey(c.PublicKey), c.SignCount, c.BackupEligible, c.BackedUp})
		}
		for _, k := range d.DeviceKeys {
			sd.DeviceKeys = append(sd.DeviceKeys, marshalKey(k))
		}
		out.Devices = append(out.Devices, sd)
	}
	sort.Slice(out.Devices, func(i, j int) bool { return out.Devices[i].ID < out.Devices[j].ID })
	b, _ := json.Marshal(out)
	return b
}

// decodeState runs before the registry exists, on the bytes of an earlier run.
func decodeState(data []byte) (map[string]*Device, map[string]bool, bool, error) {
	bad := errors.New("device: saved state is not valid")
	var in savedState
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&in) != nil || in.Version != 1 {
		return nil, nil, false, bad
	}
	// Exactly one object: anything after it, even a stray bracket, refuses the file.
	if _, err := d.Token(); err != io.EOF {
		return nil, nil, false, bad
	}
	used := make(map[string]bool)
	for _, id := range in.UsedIDs {
		if id == "" || used[id] {
			return nil, nil, false, bad
		}
		used[id] = true
	}
	devices := make(map[string]*Device)
	credentials := make(map[string]bool)
	keys := make(map[string]bool)
	for _, sd := range in.Devices {
		// The live caps: AddPasskey stops at 4 passkeys, AddDeviceKey at 2 keys.
		if sd.ID == "" || !used[sd.ID] || devices[sd.ID] != nil || !validLabel(sd.Label) || len(sd.Passkeys) > 4 || len(sd.DeviceKeys) > 2 {
			return nil, nil, false, bad
		}
		dev := &Device{ID: sd.ID, Label: sd.Label, IssuerID: sd.IssuerID, Created: sd.Created, Revoked: sd.Revoked}
		for _, p := range sd.Passkeys {
			pub, e := devicePublic(p.PublicKey)
			// The registration verifier's credential-ID bounds: 16 to 1023 bytes.
			if e != nil || len(p.ID) < 16 || len(p.ID) > 1023 || credentials[string(p.ID)] {
				return nil, nil, false, bad
			}
			credentials[string(p.ID)] = true
			dev.Passkeys = append(dev.Passkeys, webauthn.Credential{ID: bytes.Clone(p.ID), PublicKey: pub, SignCount: p.SignCount, BackupEligible: p.BackupEligible, BackedUp: p.BackedUp})
		}
		for _, raw := range sd.DeviceKeys {
			pub, e := devicePublic(raw)
			if e != nil || keys[string(raw)] {
				return nil, nil, false, bad
			}
			keys[string(raw)] = true
			dev.DeviceKeys = append(dev.DeviceKeys, pub)
		}
		devices[sd.ID] = dev
	}
	// A paired device names its issuer, which pairing required to be another
	// device; devices are never removed except all at once by Reset, so the
	// issuer (revoked or not) is always in the same file.
	for _, dev := range devices {
		if dev.IssuerID != "" && (dev.IssuerID == dev.ID || devices[dev.IssuerID] == nil) {
			return nil, nil, false, bad
		}
	}
	return devices, used, in.Killed, nil
}

// ErrNotSaved: the change took effect in memory but could not be saved (DS1).
var ErrNotSaved = errors.New("device: not saved")

// persist is deferred at the start of every borrow that can change durable
// state, so it runs under the lock after the change. It saves only when the
// durable state changed. A failed save keeps the change in memory, marks the
// registry unsaved and returns ErrNotSaved; it is retried on the next such
// borrow, and by any borrow once retryEvery has passed (Registry.with).
func (s *registryState) persist(r *Registry) error {
	if r.config.Save == nil {
		return nil
	}
	b := encodeState(s.devices, s.usedIDs, s.killed)
	if bytes.Equal(b, s.saved) {
		s.unsaved = false
		return nil
	}
	s.tried = r.config.Now()
	if r.config.Save(b) != nil {
		s.unsaved = true
		return ErrNotSaved
	}
	s.saved = b
	s.unsaved = false
	return nil
}

// retryEvery bounds the read-time retry of an unsaved state (DS1).
const retryEvery = 10 * time.Second

// retry saves an unsaved state again once retryEvery has passed since the
// last attempt, on the registry's clock. It runs at the start of every borrow.
func (s *registryState) retry(r *Registry) {
	if s.unsaved && r.config.Now().Sub(s.tried) >= retryEvery {
		_ = s.persist(r)
	}
}
