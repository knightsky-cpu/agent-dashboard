package api

// Phase B (docs/briefs/pb-owner-pass.md): the session's pass and owner proof,
// kept from the unlock that minted them, and bound with the page's tab to an
// agent machine's ticket or end.

import (
	"net/http"
	"time"

	"agentdashboard/terminal/gateway/internal/agentproto"
	"agentdashboard/terminal/gateway/internal/agents"
)

// IdleLock (PBc item 7): a session with no input for this long loses its
// pass; the next agent ticket or end answers owner_unverified, expired.
const IdleLock = 15 * time.Minute

// ownerPass is one session's pass: the statement, its owner proof, and its
// expiry (unix ms) as the pass states it; touched, the session's last input
// on the hub's clock since the pass was kept, and locked, set once the
// session went IdleLock without input.
type ownerPass struct {
	pass    string
	proof   agentproto.OwnerProof
	expires int64
	touched time.Time
	locked  bool
}

// touch is every input on a session (a request, a pane's input): it records
// the input on the session table, and first locks the session's pass when
// the last input was IdleLock or more ago (PBc). Locked stays locked until
// an unlock keeps a new pass.
func (a *API) touch(id string) bool {
	now := a.config.Now()
	a.mu.Lock()
	if o, ok := a.passes[id]; ok && !o.locked {
		if now.Sub(o.touched) >= IdleLock {
			o.locked = true
		} else {
			o.touched = now
		}
		a.passes[id] = o
	}
	a.mu.Unlock()
	return a.config.Sessions.Touch(id)
}

func keyProof(p payload) agentproto.OwnerProof {
	return agentproto.OwnerProof{Kind: agentproto.KindDeviceKey, PublicKey: p.PublicKey, Signature: p.Signature}
}

func passkeyProof(p payload) agentproto.OwnerProof {
	return agentproto.OwnerProof{Kind: agentproto.KindPasskey, CredentialID: p.CredentialID, ClientDataJSON: p.ClientDataJSON, AuthenticatorData: p.AuthenticatorData, Signature: p.Signature}
}

func (a *API) pass(id string) (ownerPass, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	o, ok := a.passes[id]
	return o, ok
}

// keepPass stores the unlock's pass with the session it opened, replacing
// any older one. An unlock with no pass keeps the session's earlier pass
// (old, had) under the rotated id (builder choice 1), locked if it was. The
// registry has checked the pass; a session already ended meanwhile keeps
// nothing. The unlock is input, so the idle time starts again.
func (a *API) keepPass(next string, p payload, proof agentproto.OwnerProof, old ownerPass, had bool) {
	o := old
	if p.Pass != "" {
		parsed, err := agentproto.ParsePass(p.Pass)
		if err != nil {
			return
		}
		o, had = ownerPass{pass: p.Pass, proof: proof, expires: parsed.Expires}, true
	}
	if !had {
		return
	}
	o.touched = a.config.Now()
	a.mu.Lock()
	a.passes[next] = o
	a.mu.Unlock()
	if _, live := a.config.Sessions.Get(next); !live {
		a.mu.Lock()
		delete(a.passes, next)
		a.mu.Unlock()
	}
}

// ownerAuth is item 2's check before an agent machine's ticket or end: the
// session has a pass that has not expired on the hub's clock nor been
// locked by IdleLock, and the request carries a tab. Otherwise it answers
// 403 owner_unverified, with expired:true when the hub's copy of the pass
// has expired (Q4) or was locked (PBc), which it then drops.
func (a *API) ownerAuth(w http.ResponseWriter, sessionID string, tab *agentproto.Tab) (*agents.OwnerAuth, bool) {
	now := a.config.Now().UnixMilli()
	a.mu.Lock()
	o, ok := a.passes[sessionID]
	expired := ok && (o.locked || o.expires <= now)
	if expired {
		delete(a.passes, sessionID)
	}
	a.mu.Unlock()
	switch {
	case expired:
		reply(w, 403, map[string]any{"error": "owner_unverified", "expired": true})
		return nil, false
	case !ok || tab == nil:
		refuse(w, 403, "owner_unverified")
		return nil, false
	}
	return &agents.OwnerAuth{Pass: o.pass, Proof: o.proof, Tab: *tab}, true
}
