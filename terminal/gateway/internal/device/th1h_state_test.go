package device

import "testing"

// TH1H: version 2 files written by builds 484a868 and 4bef9fb carry
// endorsements {key, by, proof} with no label. PBc drops and counts such an
// endorsement; it never refuses the file.

func TestTH1HMissingEndorsementLabelIsDroppedNotFatal(t *testing.T) {
	old := th1cEdit(t, pbbV2(t), func(m map[string]any) {
		th1cEach(t, m, "endorsements", func(o map[string]any) { delete(o, "label") })
	})
	_, _, _, dropped, err := decodeStateDropping(old, origin)
	if err != nil || dropped != 1 {
		t.Fatalf("missing label: err %v dropped %d, want load with 1 dropped", err, dropped)
	}
	// The registry starts and counts it.
	f, _ := pbFrom(t, old)
	if n := f.r.Counts().DroppedEndorsements; n != 1 {
		t.Fatalf("registry dropped %d, want 1", n)
	}
}

// Coverage: an explicit null label is still damage.
func TestTH1HNullEndorsementLabelStillRefused(t *testing.T) {
	th1cRefuses(t, "null label", th1cEdit(t, pbbV2(t), func(m map[string]any) {
		th1cEach(t, m, "endorsements", func(o map[string]any) { o["label"] = nil })
	}))
}
