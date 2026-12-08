package device

import (
	"bytes"
	"sort"
	"time"
)

// DeviceInfo is a value snapshot without public keys or credential material.
type DeviceInfo struct {
	ID, Label            string
	Created              time.Time
	Revoked              bool
	Passkeys, DeviceKeys int
	PairedBy             string
}

// RegistryCounts contains aggregate metadata and the registry's kill state.
// HTTP wiring uses Killed to refuse even unauthenticated enrollment and pages;
// the admin status response emits only the numeric counts.
type RegistryCounts struct {
	Devices, Revoked, Passkeys, DeviceKeys int
	Killed                                 bool
}

func deviceInfo(d *Device) DeviceInfo {
	return DeviceInfo{d.ID, d.Label, d.Created, d.Revoked, len(d.Passkeys), len(d.DeviceKeys), d.IssuerID}
}
func (r *Registry) Devices() (out []DeviceInfo) {
	r.with(func(s *registryState) {
		out = make([]DeviceInfo, 0, len(s.devices))
		for _, d := range s.devices {
			out = append(out, deviceInfo(d))
		}
	})
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return
}
func (r *Registry) DeviceInfo(id string) (out DeviceInfo, ok bool) {
	r.with(func(s *registryState) {
		if d := s.devices[id]; d != nil {
			out = deviceInfo(d)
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
