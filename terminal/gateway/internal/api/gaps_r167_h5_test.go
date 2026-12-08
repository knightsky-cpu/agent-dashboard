package api

import (
	"path/filepath"
	"testing"
)

// Review 167 F2 and F3: /ws refuses a repeated machine even beside another key,
// and a machine name it cannot use, before the ticket is spent.
func TestH5SocketMachineQueryRefused(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	ticket := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	base := "/ws?ticket=" + ticket + "&shell=lab-term-1"
	for _, query := range []string{
		"&machine=alpha&machine=evil&extra=1",
		"&machine=&machine=evil&extra=1",
		"&machine=a/b",
		"&machine=a%20b",
		"&machine=" + "abcdefghijklmnopqrstuvwxy",
	} {
		if got := f.request(t, "GET", base+query, nil, 400)["error"]; got != "bad_request" {
			t.Fatal(query, got)
		}
	}
	// None of those refusals spent the ticket.
	f.request(t, "GET", base, nil, 426)
}

// Review 167 F4: adding a passkey checks each binary field as canonical
// base64url, once the session is fresh, before the registry sees it.
func TestH5AddPasskeyChecksEveryField(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	// A refusal here never reaches the registry, so one live challenge serves all.
	o := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "register"}, 200)
	for _, field := range []string{"challenge", "clientDataJSON", "attestationObject"} {
		for _, bad := range []string{"A+", "AA\nAA"} {
			body := map[string]any{"challenge": o["challenge"], "clientDataJSON": "AA", "attestationObject": "AA"}
			body[field] = bad
			if got := f.request(t, "POST", "/api/passkeys/add", body, 400)["error"]; got != "bad_request" {
				t.Fatal(field, bad, got)
			}
		}
	}
}

// Review 167 M1: a file whose name the asset path rule refuses is skipped.
func TestH5AssetNameRuleSkips(t *testing.T) {
	web := t.TempDir()
	writeFile(t, filepath.Join(web, "ok.mjs"), "ok")
	for _, name := range []string{"bad name.mjs", "a#b.mjs", "a?b.mjs", "a%b.mjs", "é.mjs"} {
		writeFile(t, filepath.Join(web, name), "x")
	}
	writeFile(t, filepath.Join(web, "sub dir", "x.mjs"), "x")
	assets, err := loadAssets(web)
	if err != nil || len(assets) != 2 || string(assets["/assets/ok.mjs"].body) != "ok" {
		var names []string
		for k := range assets {
			names = append(names, k)
		}
		t.Fatal("served", names, err)
	}
}

// Review 167 N3: ending one session drops only its own tickets.
func TestH5SessionEndKeepsOtherSessionsTickets(t *testing.T) {
	f := setup(t)
	f.enroll(t)
	f.step(t, 1)
	_, paired, issuer := f.pairPasskey(t)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	f.cookie = paired
	options := f.request(t, "POST", "/api/challenge", map[string]any{"ceremony": "assert"}, 200)
	ch := decode(t, options["challenge"])
	id, cd, ad, sig := assertion(2, ch, 1)
	f.request(t, "POST", "/api/stepup/finish", map[string]any{"challenge": encode(ch), "credentialId": encode(id), "clientDataJSON": encode(cd), "authenticatorData": encode(ad), "signature": encode(sig)}, 200)
	paired = f.cookie // the step-up rotated the paired session
	kept := f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)["ticket"].(string)
	f.cookie = issuer
	f.request(t, "POST", "/api/ticket", map[string]any{"shell": "lab-term-1"}, 200)
	f.step(t, 2) // ends the issuer's session and its ticket
	f.api.mu.Lock()
	left := len(f.api.tickets)
	f.api.mu.Unlock()
	if left != 1 {
		t.Fatal("tickets left", left)
	}
	f.cookie = paired
	f.request(t, "GET", "/ws?ticket="+kept+"&shell=lab-term-1", nil, 426)
}
