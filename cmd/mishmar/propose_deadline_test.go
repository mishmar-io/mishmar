package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/mishmar-io/mishmar/api"
)

// proposeSeen runs "mishmar propose" with --key against an engine that
// answers every proposal with d. It returns what the command printed, its
// error, and the deadline of the proposal the engine received.
func proposeSeen(t *testing.T, d api.Decision, args ...string) (string, error, time.Duration) {
	t.Helper()
	const keyID = "key_main_abcdefgh2345"
	secret, _ := newAPIKey(t, "self", keyID)
	t.Setenv("MISHMAR_AGENT_SECRET", secret)
	var seen api.ProposalSubmit
	posts := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/proposals" {
			http.NotFound(w, r)
			return
		}
		posts++
		_ = json.NewDecoder(r.Body).Decode(&seen)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(d)
	}))
	t.Cleanup(srv.Close)
	out, err := execute(context.Background(), t, strings.NewReader(""), 10*time.Second,
		append([]string{"propose", "--engine", srv.URL + "/v1", "--key", keyID, "--connected-account", "ta_1", "--symbol", "BTC"}, args...)...)
	if posts != 1 {
		t.Fatalf("the engine received %d proposals, want 1\n%s", posts, out)
	}
	return out, err, seen.ExpiresAt.Sub(seen.ProposedAt)
}

func allowed() api.Decision {
	return api.Decision{Id: "dec_1", Verdict: api.VerdictAllow,
		Proposal: api.Proposal{Kind: api.ProposalKindOrder, Venue: api.VenueHyperliquid, Symbol: "BTC", Side: api.SideBuy, Size: "0.001", NotionalUsd: "50"}}
}

// Without --valid-for an order's deadline is five minutes and a cancel's is
// one. With it, the deadline is the one given.
func TestProposeDeadlineWhenNoneIsGiven(t *testing.T) {
	order := []string{"--side", "buy", "--size", "0.001", "--price", "50000"}
	for _, c := range []struct {
		name string
		args []string
		want time.Duration
	}{
		{"an order", order, 5 * time.Minute},
		{"a cancel", []string{"--cancel", "msh-agt-0001"}, time.Minute},
		{"an order with 45s", append([]string{"--valid-for", "45s"}, order...), 45 * time.Second},
		{"an order with 1m", append([]string{"--valid-for", "1m"}, order...), time.Minute},
		{"a cancel with 5m", []string{"--cancel", "msh-agt-0001", "--valid-for", "5m"}, 5 * time.Minute},
	} {
		out, err, got := proposeSeen(t, allowed(), c.args...)
		if err != nil {
			t.Fatalf("%s: %v\n%s", c.name, err, out)
		}
		if got != c.want {
			t.Errorf("%s: the proposal's deadline is %s, want %s", c.name, got, c.want)
		}
	}
}

// An order sent in one step that needs approval, with a deadline under
// seventy seconds, cannot be sent: the command prints the decision, then
// fails with the reason. It proposes nothing a second time.
func TestProposeFailsWhenTheDeadlineIsTooShortForApproval(t *testing.T) {
	at := time.Date(2026, 11, 24, 9, 0, 0, 0, time.UTC)
	approval := "apr_1"
	held := func(validFor time.Duration) api.Decision {
		d := allowed()
		d.Verdict, d.ApprovalId = api.VerdictRequireApproval, &approval
		d.Proposal.ExpiresAt = at.Add(validFor)
		d.Submission = &api.DecisionSubmission{ProposedAt: at, VenueMessage: &api.ProposalVenueMessage{}}
		return d
	}
	order := []string{"--side", "buy", "--size", "0.001", "--price", "50000"}

	out, err, _ := proposeSeen(t, held(60*time.Second), order...)
	want := "This order needs approval, and its deadline (60 s) is too short: an approved order is sent no sooner than 70 seconds after it was proposed, so this one will not be sent. Propose it again with a deadline of at least 180 seconds."
	if err == nil || err.Error() != want {
		t.Fatalf("got error %v\nwant %q\n%s", err, want, out)
	}
	if !strings.Contains(out, "decision dec_1: require_approval") || !strings.Contains(out, "parked for approval apr_1") {
		t.Fatalf("the decision is not printed before the failure:\n%s", out)
	}

	// Seventy seconds or more leaves room for an approval: no failure.
	for _, validFor := range []time.Duration{70 * time.Second, 179 * time.Second, 300 * time.Second} {
		if out, err, _ := proposeSeen(t, held(validFor), order...); err != nil {
			t.Fatalf("%s: %v\n%s", validFor, err, out)
		}
	}
	// Signed through the channel (no one-step message): not held, no failure.
	d := held(60 * time.Second)
	d.Submission.VenueMessage = nil
	if out, err, _ := proposeSeen(t, d, order...); err != nil {
		t.Fatalf("through the channel: %v\n%s", err, out)
	}
}
