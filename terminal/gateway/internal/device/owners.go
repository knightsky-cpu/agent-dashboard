package device

// Phase B (docs/briefs/pb-owner-pass.md, item 4 and the lead's rulings):
// each device's owner keys, the endorsements stored beside it, the owners
// list the hub sends its agents, and whether a device is endorsed. PBc
// (docs/briefs/pbc-purpose-signing.md): only the app's device key approves.

import (
	"errors"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/audit"
)

// ErrApproveInApp refuses a passkey's endorsement proof: Approve is the Lab
// Ops app's device key only (PBc), so the page says to approve from the app.
var ErrApproveInApp = errors.New("device: approve in app")

// maxEndorsements caps the endorsements stored beside one device.
const maxEndorsements = 16

// endorseFresh is the step-up an endorsement needs, as the shell routes'.
const endorseFresh = 5 * time.Minute

// ErrOwnersLimit refuses a change that would make the owners frame the hub
// sends its agents too big for them to read (TH1-4).
var ErrOwnersLimit = errors.New("device: owners limit")

// ownersMargin is what the frame's wrapper and type field need beyond the
// owners themselves, so the registry stops this far below MaxFrame.
const ownersMargin = 4096

// ownersFit measures the whole encoded owners frame with d in place of the
// device at key replace (d alone, added, when replace is empty) and says
// whether it stays within MaxFrame-ownersMargin. Nothing is changed.
func (s *registryState) ownersFit(replace string, d *Device) bool {
	key := replace
	if key == "" {
		key = "\x00tentative"
	}
	old, had := s.devices[key]
	s.devices[key] = d
	o := s.owners()
	if had {
		s.devices[key] = old
	} else {
		delete(s.devices, key)
	}
	return len(agentproto.Encode(agentproto.Frame{Type: "owners", Owners: &o})) <= agentproto.MaxFrame-ownersMargin
}

// ownerKeys are a device's owner keys: its device keys, then its passkeys,
// each in the order added (at most 2 + 4 = 6).
func ownerKeys(d *Device) []agentproto.OwnerKey {
	out := make([]agentproto.OwnerKey, 0, len(d.DeviceKeys)+len(d.Passkeys))
	for _, k := range d.DeviceKeys {
		out = append(out, agentproto.DeviceKeyOwner(marshalKey(k)))
	}
	for _, c := range d.Passkeys {
		out = append(out, agentproto.PasskeyOwner(c.ID, marshalKey(c.PublicKey)))
	}
	return out
}

func holds(keys []agentproto.OwnerKey, k agentproto.OwnerKey) bool {
	for _, x := range keys {
		if x == k {
			return true
		}
	}
	return false
}

// Endorse stores the acting device's endorsement of the target (PB item 4,
// PBc). A passkey proof is refused with ErrApproveInApp. Otherwise the
// session needs a fresh step-up, and proof must be by one of the acting
// device's own device keys: its version 2 approve signature over the endorse
// statement for one of the target's keys (each is tried) and the target's
// current label. A repeat by the same key for the same key replaces the old
// one.
func (r *Registry) Endorse(sessionID, target string, proof agentproto.OwnerProof) (err error) {
	defer func() { r.recordSaved(audit.DeviceEndorsed, sessionID, target, err) }()
	r.with(func(s *registryState) {
		defer s.report(r, &err)
		if err = s.prepare(r); err != nil {
			return
		}
		acting, item, e := s.deviceSession(r, sessionID)
		if e != nil {
			err = e
			return
		}
		if proof.Kind == agentproto.KindPasskey {
			err = ErrApproveInApp
			return
		}
		if !fresh(r.config.Now(), item, endorseFresh) {
			err = errors.New("device: stale step-up")
			return
		}
		d := s.devices[target]
		if d == nil || d.Revoked || d.ID == acting.ID {
			err = errors.New("device: target")
			return
		}
		var by agentproto.OwnerKey
		// A passkey proof was refused above, so only a device key can be named.
		for _, k := range ownerKeys(acting) {
			if proof.Names(k) {
				by = k
			}
		}
		if by.Kind == "" {
			err = errors.New("device: key")
			return
		}
		origin := r.config.WebAuthn.Origin
		for _, key := range ownerKeys(d) {
			st, e := agentproto.EndorseStatementV2(origin, key, d.Label)
			if e != nil || !agentproto.VerifyOwnerProof(agentproto.PurposeApprove, origin, by, proof, st) {
				continue
			}
			en := agentproto.Endorsement{Key: key, By: by, Label: d.Label, Proof: proof}
			tentative := cloneDevice(d)
			if err = tentative.endorse(en); err != nil {
				return
			}
			if !s.ownersFit(d.ID, &tentative) {
				err = ErrOwnersLimit
				return
			}
			err = d.endorse(en)
			return
		}
		err = errors.New("device: signature")
	})
	return
}

func (d *Device) endorse(e agentproto.Endorsement) error {
	for i, old := range d.Endorsements {
		if old.Key == e.Key && old.By == e.By {
			d.Endorsements[i] = e
			return nil
		}
	}
	if len(d.Endorsements) >= maxEndorsements {
		return errors.New("device: endorsement limit")
	}
	d.Endorsements = append(d.Endorsements, e)
	return nil
}

// Owners is the hub's owners frame (PB item 3): every live device's owner
// keys, by device id, and the endorsements of those keys by those keys.
func (r *Registry) Owners() (out agentproto.Owners) {
	r.with(func(s *registryState) { out = s.owners() })
	return
}

func (s *registryState) owners() agentproto.Owners {
	out := agentproto.Owners{Keys: []agentproto.OwnerKey{}, Endorsements: []agentproto.Endorsement{}}
	live := s.live()
	for _, d := range live {
		out.Keys = append(out.Keys, ownerKeys(d)...)
	}
	for _, d := range live {
		mine := ownerKeys(d)
		for _, e := range d.Endorsements {
			if holds(mine, e.Key) && holds(out.Keys, e.By) && !holds(mine, e.By) {
				out.Endorsements = append(out.Endorsements, e)
			}
		}
	}
	return out
}

// live is the devices not revoked, in id order.
func (s *registryState) live() []*Device {
	out := make([]*Device, 0, len(s.devices))
	for _, d := range s.devices {
		if !d.Revoked {
			out = append(out, d)
		}
	}
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j].ID < out[j-1].ID; j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}

// endorsed: the live roots, then every live device with an endorsement of
// one of its keys by a key of another device already endorsed, until none
// is added (Q3; the page's "Not approved" only).
func (s *registryState) endorsed() map[string]bool {
	out := make(map[string]bool)
	live := s.live()
	for _, d := range live {
		if d.Root {
			out[d.ID] = true
		}
	}
	for added := true; added; {
		added = false
		for _, d := range live {
			if out[d.ID] {
				continue
			}
			mine := ownerKeys(d)
			for _, e := range d.Endorsements {
				if !holds(mine, e.Key) {
					continue
				}
				for _, x := range live {
					if x.ID != d.ID && out[x.ID] && holds(ownerKeys(x), e.By) {
						out[d.ID], added = true, true
					}
				}
			}
		}
	}
	return out
}
