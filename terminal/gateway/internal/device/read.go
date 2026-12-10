package device

import (
	"bytes"
	"sort"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
)

// DeviceInfo is a value snapshot without credential material. Its only keys
// are the public owner keys the page needs to endorse a device (PB, Q2).
type DeviceInfo struct {
	ID, Label            string
	Created              time.Time
	Revoked              bool
	Passkeys, DeviceKeys int
	PairedBy             string
	// PB: the device's owner keys (public, canonical form) and whether it is
	// endorsed (a root, or endorsed through a chain from one; Q3).
	OwnerKeys []agentproto.OwnerKey
	Endorsed  bool
}

// RegistryCounts contains aggregate metadata and the registry's kill state.
// HTTP wiring uses Killed to refuse even unauthenticated enrollment and pages;
// the admin status response emits only the numeric counts.
type RegistryCounts struct {
	Devices, Revoked, Passkeys, DeviceKeys int
	Killed                                 bool
	// DroppedEndorsements: stored endorsements the load dropped (PBc).
	DroppedEndorsements int
}

func deviceInfo(d *Device, endorsed map[string]bool) DeviceInfo {
	return DeviceInfo{d.ID, d.Label, d.Created, d.Revoked, len(d.Passkeys), len(d.DeviceKeys), d.IssuerID, ownerKeys(d), endorsed[d.ID]}
}
func (r *Registry) Devices() (out []DeviceInfo) {
	r.with(func(s *registryState) {
		out = make([]DeviceInfo, 0, len(s.devices))
		endorsed := s.endorsed()
		for _, d := range s.devices {
			out = append(out, deviceInfo(d, endorsed))
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return
}
func (r *Registry) DeviceInfo(id string) (out DeviceInfo, ok bool) {
	r.with(func(s *registryState) {
		if d := s.devices[id]; d != nil {
			out = deviceInfo(d, s.endorsed())
			ok = true
		}
	})
	return
}
func (r *Registry) CredentialIDs(id string) (out [][]byte) {
	r.with(func(s *registryState) {
		out = make([][]byte, 0)
		if d := s.devices[id]; d != nil && !d.Revoked {
			for _, c := range d.Passkeys {
				out = append(out, bytes.Clone(c.ID))
			}
		}
	})
	return
}
func (r *Registry) Counts() (out RegistryCounts) {
	r.with(func(s *registryState) {
		out.Killed = s.killed
		out.DroppedEndorsements = s.dropped
		for _, d := range s.devices {
			if d.Revoked {
				out.Revoked++
				continue
			}
			out.Devices++
			out.Passkeys += len(d.Passkeys)
			out.DeviceKeys += len(d.DeviceKeys)
		}
	})
	return
}
