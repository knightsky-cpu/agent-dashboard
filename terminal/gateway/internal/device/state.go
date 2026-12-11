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

	"agentdashboard/terminal/gateway/internal/agentproto"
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

// savedDevice is version 2 (PB): version 1's fields, then root and the
// endorsements stored beside the device. Version 1 files still load, as
// savedStateV1, and every device in one becomes a root (Q3).
type savedDevice struct {
	savedDeviceV1
	Root         bool                     `json:"root"`
	Endorsements []agentproto.Endorsement `json:"endorsements"`
}
type savedStateV1 struct {
	Version int             `json:"version"`
	Killed  bool            `json:"killed"`
	UsedIDs []string        `json:"usedIds"`
	Devices []savedDeviceV1 `json:"devices"`
}
type savedDeviceV1 struct {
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
	out := savedState{Version: 2, Killed: killed, UsedIDs: []string{}, Devices: []savedDevice{}}
	for id := range used {
		out.UsedIDs = append(out.UsedIDs, id)
	}
	sort.Strings(out.UsedIDs)
	for _, d := range devices {
		sd := savedDevice{savedDeviceV1{ID: d.ID, Label: d.Label, IssuerID: d.IssuerID, Created: d.Created.UTC(), Revoked: d.Revoked, Passkeys: []savedPasskey{}, DeviceKeys: [][]byte{}},
			d.Root, append([]agentproto.Endorsement{}, d.Endorsements...)}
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

// deviceFields are the fields version 2 writes for every device.
var deviceFields = []string{"id", "label", "issuerId", "created", "revoked", "passkeys", "deviceKeys", "root", "endorsements"}

// isNull: the field is present and JSON null. absent: missing or null.
func isNull(raw json.RawMessage) bool { return string(raw) == "null" }
func absent(raw json.RawMessage) bool { return raw == nil || isNull(raw) }

// Fields the writer always writes, per object. Fields its omitempty tags may
// leave out (a credential id, a proof's optional parts) are not listed.
var (
	deviceFieldsV1 = []string{"id", "label", "issuerId", "created", "revoked", "passkeys", "deviceKeys"}
	passkeyFields  = []string{"id", "publicKey", "signCount", "backupEligible", "backedUp"}
	// No label: builds 484a868 and 4bef9fb wrote endorsements as {key, by,
	// proof}. Such an endorsement is dropped and counted (PBc), never fatal;
	// an explicit null label is still damage (shapeOK).
	endorseFields    = []string{"key", "by", "proof"}
	ownerKeyFields   = []string{"kind", "publicKey"}
	ownerProofFields = []string{"kind"}
)

// objectWith reads raw as one JSON object that has every named field, none
// null. It returns the object, or false.
func objectWith(raw json.RawMessage, fields []string) (map[string]json.RawMessage, bool) {
	var o map[string]json.RawMessage
	if absent(raw) || json.Unmarshal(raw, &o) != nil || o == nil {
		return nil, false
	}
	for _, f := range fields {
		if absent(o[f]) {
			return nil, false
		}
	}
	return o, true
}

// listOf reads raw as a JSON array of objects, each checked with check.
func listOf(raw json.RawMessage, check func(json.RawMessage) bool) bool {
	var items []json.RawMessage
	if absent(raw) || json.Unmarshal(raw, &items) != nil {
		return false
	}
	for _, it := range items {
		if !check(it) {
			return false
		}
	}
	return true
}

// shapeOK checks that every field the writer of this version always writes is
// present and not null, at every level (TH1-6). The typed decode that follows
// would turn a null or a gap into a zero value: a null revoked un-revokes a
// device, a null signCount switches off the replay counter.
func shapeOK(data []byte, version int) bool {
	top, ok := objectWith(data, []string{"killed", "usedIds", "devices"})
	if !ok {
		return false
	}
	return listOf(top["devices"], func(raw json.RawMessage) bool {
		fields := deviceFieldsV1
		if version == 2 {
			fields = deviceFields
		}
		d, ok := objectWith(raw, fields)
		if !ok {
			return false
		}
		if !listOf(d["passkeys"], func(p json.RawMessage) bool { _, ok := objectWith(p, passkeyFields); return ok }) {
			return false
		}
		if version != 2 {
			return true
		}
		return listOf(d["endorsements"], func(raw json.RawMessage) bool {
			e, ok := objectWith(raw, endorseFields)
			if !ok || isNull(e["label"]) {
				return false
			}
			_, k := objectWith(e["key"], ownerKeyFields)
			_, by := objectWith(e["by"], ownerKeyFields)
			_, pr := objectWith(e["proof"], ownerProofFields)
			return k && by && pr
		})
	})
}

// strict decodes exactly one object into v: no unknown fields, nothing after it.
func strict(data []byte, v any) bool {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil {
		return false
	}
	// Exactly one object: anything after it, even a stray bracket, refuses the file.
	_, err := d.Token()
	return err == io.EOF
}

// decodeState is decodeStateDropping without the count.
func decodeState(data []byte, origin string) (map[string]*Device, map[string]bool, bool, error) {
	devices, used, killed, _, err := decodeStateDropping(data, origin)
	return devices, used, killed, err
}

// decodeStateDropping runs before the registry exists, on the bytes of an
// earlier run. origin is the hub's: stored endorsements are checked again
// for it, and those no longer valid are dropped and counted (PBc).
func decodeStateDropping(data []byte, origin string) (map[string]*Device, map[string]bool, bool, int, error) {
	devices, used, killed, err := decodeStrict(data)
	if err != nil {
		return nil, nil, false, 0, err
	}
	dropped, ok := keepValidEndorsements(devices, origin)
	if !ok {
		return nil, nil, false, 0, errors.New("device: saved state is not valid")
	}
	return devices, used, killed, dropped, nil
}

// decodeStrict reads the file strictly, all but the endorsements' proofs.
func decodeStrict(data []byte) (map[string]*Device, map[string]bool, bool, error) {
	bad := errors.New("device: saved state is not valid")
	var probe struct {
		Version int `json:"version"`
	}
	if json.Unmarshal(data, &probe) != nil {
		return nil, nil, false, bad
	}
	var in savedState
	switch probe.Version {
	case 1:
		// Migration (PB, Q3): every device of a version-1 file is a root.
		var v1 savedStateV1
		if !strict(data, &v1) || v1.Version != 1 {
			return nil, nil, false, bad
		}
		// Version 1 always wrote every field: a null or a gap is damage (PBb F2, TH1-6).
		if !shapeOK(data, 1) {
			return nil, nil, false, bad
		}
		in = savedState{Version: 1, Killed: v1.Killed, UsedIDs: v1.UsedIDs}
		for _, sd := range v1.Devices {
			in.Devices = append(in.Devices, savedDevice{sd, true, []agentproto.Endorsement{}})
		}
	case 2:
		if !strict(data, &in) || in.Version != 2 {
			return nil, nil, false, bad
		}
		// Version 2 always writes every field: a missing one, or a null that
		// would load as a zero value, is damage (PBb F2, TH1-6).
		if !shapeOK(data, 2) {
			return nil, nil, false, bad
		}
	default:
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
		if len(sd.Endorsements) > maxEndorsements {
			return nil, nil, false, bad
		}
		dev := &Device{ID: sd.ID, Label: sd.Label, IssuerID: sd.IssuerID, Created: sd.Created, Revoked: sd.Revoked, Root: sd.Root, Endorsements: sd.Endorsements}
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

// keepValidEndorsements checks every stored endorsement as Endorse made it.
// Its shape is checked as before, and a fault refuses the file (ok false):
// of one of the device's own keys, by a key of another device in the file
// (revoked or not), each pair once. Its proof must be valid under PBc's
// rules: a device key's version 2 approve signature over the endorse
// statement for origin, its key and the device's label. One that is not (a
// passkey's, a version 1 device key's) is dropped from the device and
// counted, never fatal.
func keepValidEndorsements(devices map[string]*Device, origin string) (dropped int, ok bool) {
	for _, d := range devices {
		mine := ownerKeys(d)
		seen := make(map[[2]agentproto.OwnerKey]bool)
		kept := []agentproto.Endorsement{}
		for _, e := range d.Endorsements {
			if !holds(mine, e.Key) || holds(mine, e.By) || seen[[2]agentproto.OwnerKey{e.Key, e.By}] {
				return 0, false
			}
			seen[[2]agentproto.OwnerKey{e.Key, e.By}] = true
			found := false
			for _, x := range devices {
				found = found || x.ID != d.ID && holds(ownerKeys(x), e.By)
			}
			if !found {
				return 0, false
			}
			st, err := agentproto.EndorseStatementV2(origin, e.Key, e.Label)
			if e.Label != d.Label || err != nil || !agentproto.VerifyOwnerProof(agentproto.PurposeApprove, origin, e.By, e.Proof, st) {
				dropped++
				continue
			}
			kept = append(kept, e)
		}
		d.Endorsements = kept
	}
	return dropped, true
}
