package session

import (
	"sync"
	"testing"
	"time"
)

// Keep issuing until Kill refuses the caller, rather than letting one-shot
// contenders finish before Kill's final locked phase. A slow injected clock
// keeps the mutex contended even on one CPU; it does not advance session time.
// Every returned session and each issuer's newest bootstrap code are checked
// after all calls finish. Eight newest codes fit within the ten-attempt budget.
func TestKillStopsContinuousIssuance(t *testing.T) {
	for _, operation := range []string{"Create", "NewBootstrap"} {
		t.Run(operation, func(t *testing.T) {
			issuers := 8
			for round := 0; round < 8; round++ {
				table := contentionTable(t)
				now := table.config.Now
				table.config.Now = func() time.Time {
					time.Sleep(time.Millisecond)
					return now()
				}
				start := make(chan struct{})
				ready := make(chan struct{}, issuers)
				issued := make(chan struct{}, issuers)
				var workers sync.WaitGroup
				values := make([][]string, issuers)
				for i := range values {
					workers.Add(1)
					go func() {
						defer workers.Done()
						ready <- struct{}{}
						<-start
						for attempt := 0; attempt < 256; attempt++ {
							var value string
							var err error
							if operation == "Create" {
								var item Session
								item, err = table.Create("device-1")
								value = item.ID
							} else {
								value, err = table.NewBootstrap()
							}
							if attempt == 0 {
								issued <- struct{}{}
							}
							if err != nil {
								return
							}
							values[i] = append(values[i], value)
						}
						t.Error("issuer never refused by Kill")
					}()
				}
				for range values {
					waitForSignal(t, ready)
				}
				close(start)
				for range values {
					waitForSignal(t, issued)
				}
				killed := make(chan struct{})
				go func() { table.Kill(); close(killed) }()
				waitForSignal(t, killed)
				joinContenders(t, &workers)
				table.config.Now = now
				for _, chain := range values {
					if len(chain) == 0 {
						t.Fatal("issuer did not establish authority before Kill")
					}
					if operation == "NewBootstrap" {
						chain = chain[len(chain)-1:]
					}
					for i := len(chain) - 1; i >= 0; i-- {
						value := chain[i]
						if operation == "Create" && table.Allowed(value) {
							t.Fatalf("session issued during Kill survived, round %d", round)
						}
						if operation == "NewBootstrap" && table.UseBootstrap(value) {
							t.Fatalf("bootstrap issued during Kill survived, round %d", round)
						}
					}
				}
				if _, err := table.Create("device-1"); err == nil {
					t.Fatal("Create accepted after Kill")
				}
				if _, err := table.NewBootstrap(); err == nil {
					t.Fatal("NewBootstrap accepted after Kill")
				}
				table.ClearKill()
				for _, chain := range values {
					if operation == "NewBootstrap" {
						chain = chain[len(chain)-1:]
					}
					for i := len(chain) - 1; i >= 0; i-- {
						value := chain[i]
						if operation == "Create" && table.Allowed(value) || operation == "NewBootstrap" && table.UseBootstrap(value) {
							t.Fatalf("ClearKill revived authority, round %d", round)
						}
					}
				}
			}
		})
	}
}
