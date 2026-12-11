package api

import (
	"strings"
	"testing"
)

// TH1-7: the end routes carry the shell's id, so a page showing an old shell
// cannot end a newer one that reuses its name.

func TestTH1ELocalEndRefusesAStaleID(t *testing.T) {
	f, _ := ft2Setup(t)
	old := idOf(t, f.request(t, "POST", "/api/shells", map[string]any{}, 201))
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1", "id": old}, 204)
	fresh := idOf(t, f.request(t, "POST", "/api/shells", map[string]any{}, 201))
	if fresh == old {
		t.Fatal("the remade shell kept the old id")
	}
	wantCode(t, f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1", "id": old}, 404), "not_found")
	if got := shellIDs(t, f.request(t, "GET", "/api/shells", nil, 200)); got["lab-term-1"] != fresh {
		t.Fatal("the newer shell is gone", got)
	}
	// Coverage: the matching id, and no id (an old cached page), still end it.
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1", "id": fresh}, 204)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1"}, 204)
}

func TestTH1ELocalEndRefusesAMalformedID(t *testing.T) {
	f, _ := ft2Setup(t)
	f.request(t, "POST", "/api/shells", map[string]any{}, 201)
	wantCode(t, f.request(t, "POST", "/api/shells/end", map[string]any{"name": "lab-term-1", "id": "short"}, 400), "bad_request")
	if got := shellIDs(t, f.request(t, "GET", "/api/shells", nil, 200)); len(got) != 1 {
		t.Fatal("a malformed id ended a shell", got)
	}
}

func TestTH1ERemoteEndChecksTheIDFirst(t *testing.T) {
	f, a := ft2Remote(t)
	f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201)
	// An invalid id is refused before the owner check: no tab is needed.
	wantCode(t, f.request(t, "POST", "/api/shells/end", map[string]any{"machine": "beta", "name": "lab-term-1", "id": "short"}, 400), "bad_request")
	wantCode(t, f.request(t, "POST", "/api/shells/end", map[string]any{"machine": "beta", "name": "lab-term-1", "id": strings.Repeat("x", 65)}, 400), "bad_request")
	a.mu.Lock()
	sent := len(a.ends)
	a.mu.Unlock()
	if sent != 0 {
		t.Fatal("an invalid id reached the agent")
	}
}

func TestTH1ERemoteEndSendsTheID(t *testing.T) {
	f, a := ft2Remote(t)
	id := idOf(t, f.request(t, "POST", "/api/shells", map[string]any{"machine": "beta"}, 201))
	f.request(t, "POST", "/api/shells/end", f.tabbed(t, "end", map[string]any{"machine": "beta", "name": "lab-term-1", "id": id}), 204)
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.ends) != 1 || a.ends[0].ShellID != id || a.ends[0].Name != "lab-term-1" {
		t.Fatalf("end frames %+v", a.ends)
	}
}
