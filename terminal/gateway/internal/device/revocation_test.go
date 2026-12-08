package device

import (
	"testing"
	"time"
)

// Self revoke bypasses freshness; another device needs at most two-minute age.
func TestRevocationAuthorizationAndAllSessions(t *testing.T) {
	for _, age := range []time.Duration{-1, 0, 2 * time.Minute, 2*time.Minute + time.Nanosecond} {
		t.Run(age.String(), func(t *testing.T) {
			f := setup(t)
			_, a := enroll(t, f, 1)
			target, b := enroll(t, f, 2)
			extra, e := f.sessions.Create(target.ID)
			if e != nil {
				t.Fatal(e)
			}
			if age >= 0 {
				a = step(t, f, a, 1, 1)
				f.clock.Advance(age)
			}
			e = f.r.Revoke(a.ID, target.ID)
			want := age >= 0 && age <= 2*time.Minute
			if (e == nil) != want {
				t.Fatal("revoke freshness", e)
			}
			if f.sessions.Allowed(b.ID) == want || f.sessions.Allowed(extra.ID) == want {
				t.Fatal("not all target sessions ended")
			}
			if !f.sessions.Allowed(a.ID) {
				t.Fatal("actor affected")
			}
		})
	}
	f := setup(t)
	d, s := enroll(t, f, 1)
	ch := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	extra, _ := f.sessions.Create(d.ID)
	ended := 0
	f.sessions.OnEnd(func(string) { ended++ })
	if e := f.r.Revoke(s.ID, d.ID); e != nil {
		t.Fatal(e)
	}
	if f.sessions.Allowed(s.ID) || f.sessions.Allowed(extra.ID) || ended != 2 {
		t.Fatal("self revoke did not end every session once")
	}
	if _, e := f.r.Challenge(Binding{SessionID: s.ID}, Assert); e == nil {
		t.Fatal("revoked session made challenge")
	}
	id, cd, ad, sig := assertion(1, ch, 1)
	if _, e := f.r.StepUp(s.ID, ch, id, cd, ad, sig); e == nil {
		t.Fatal("revoked credential worked")
	}
	if f.r.StepUpFresh(s.ID, time.Hour) {
		t.Fatal("revoked freshness")
	}
}
func TestKillAndClearInvalidateEverything(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	s = step(t, f, s, 1, 1)
	g := f.grant(t)
	grantCh := challenge(t, f.r, Binding{GrantID: g}, Register)
	sessionCh := challenge(t, f.r, Binding{SessionID: s.ID}, Assert)
	f.r.Kill()
	if f.sessions.Allowed(s.ID) {
		t.Fatal("kill left session alive")
	}
	if _, e := f.r.BeginEnrollment("code"); e == nil {
		t.Fatal("killed enrollment")
	}
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("grant after kill")
	}
	if f.r.StepUpFresh(s.ID, time.Hour) {
		t.Fatal("killed freshness")
	}
	if e := f.r.Revoke(s.ID, d.ID); e == nil {
		t.Fatal("killed revoke")
	}
	if e := f.r.Reset(); e == nil {
		t.Fatal("reset bypassed killed state")
	}
	f.r.ClearKill()
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("clear revived grant")
	}
	cd, ao := registration(2, grantCh)
	if _, _, e := f.r.FinishEnrollment(g, "lane-2", grantCh, cd, ao); e == nil {
		t.Fatal("clear revived challenge or grant")
	}
	id, cd, ad, sig := assertion(1, sessionCh, 2)
	if _, e := f.r.StepUp(s.ID, sessionCh, id, cd, ad, sig); e == nil {
		t.Fatal("clear revived session challenge")
	}
	enroll(t, f, 3)
}
func TestGrantBeforeAnySessionDiesOnKill(t *testing.T) {
	f := setup(t)
	g := f.grant(t)
	f.r.Kill()
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("pre-session grant survived kill")
	}
	f.r.ClearKill()
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("pre-session grant revived")
	}
}
func TestResetRemovesDevicesAndNeverReusesID(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	g := f.grant(t)
	ch := challenge(t, f.r, Binding{GrantID: g}, Register)
	if e := f.r.Reset(); e != nil {
		t.Fatal(e)
	}
	f.r.with(func(st *registryState) {
		if len(st.challenges) != 0 || len(st.grants) != 0 {
			t.Error("reset retained capabilities")
		}
	})
	if f.sessions.Allowed(s.ID) {
		t.Fatal("reset left old session")
	}
	if _, e := f.r.Challenge(Binding{GrantID: g}, Register); e == nil {
		t.Fatal("reset left grant")
	}
	cd, ao := registration(2, ch)
	if _, _, e := f.r.FinishEnrollment(g, "lane-2", ch, cd, ao); e == nil {
		t.Fatal("reset left ceremony")
	}
	next, _ := enroll(t, f, 1)
	if next.ID == d.ID {
		t.Fatal("device ID reused")
	}
}
func TestEnrollmentSnapshotDoesNotExportMutableState(t *testing.T) {
	f := setup(t)
	d, s := enroll(t, f, 1)
	d.Passkeys[0].ID[0] ^= 1
	d.Passkeys[0].PublicKey.X.SetInt64(0)
	d.Passkeys[0].SignCount = 999
	_ = step(t, f, s, 1, 1)
}
