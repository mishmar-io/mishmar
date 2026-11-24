package signer

import (
	"strings"
	"testing"
	"time"

	"github.com/mishmar-io/mishmar/api"
)

// A request that names no deadline gets five minutes for an order and one
// for a cancel. A deadline it names is used as it is, shorter or longer.
func TestTheDeadlineOfARequestThatNamesNone(t *testing.T) {
	s, _ := localFixture(t)
	price, target := "100", "msh-1-abc"
	order := ProposeRequest{ConnectedAccountID: "ta_1", Symbol: "BTC", Side: "buy", Size: "1", Price: &price}
	cancel := ProposeRequest{ConnectedAccountID: "ta_1", Symbol: "BTC", Kind: "cancel", TargetClientOrderID: &target}
	for _, c := range []struct {
		name     string
		req      ProposeRequest
		validFor int
		want     time.Duration
	}{
		{"an order", order, 0, 300 * time.Second},
		{"a cancel", cancel, 0, 60 * time.Second},
		{"an order that names 45", order, 45, 45 * time.Second},
		{"an order that names 60", order, 60, 60 * time.Second},
		{"an order that names 900", order, 900, 900 * time.Second},
		{"a cancel that names 300", cancel, 300, 300 * time.Second},
	} {
		c.req.ValidForSeconds = c.validFor
		p, err := s.proposalOf(c.req)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got := p.ExpiresAt.Sub(p.ProposedAt); got != c.want {
			t.Errorf("%s: deadline %s, want %s", c.name, got, c.want)
		}
	}
	// "Cancel" and " cancel " are a cancel too, as proposalOf reads the kind.
	cancel.Kind = " Cancel "
	if p, err := s.proposalOf(cancel); err != nil || p.ExpiresAt.Sub(p.ProposedAt) != 60*time.Second {
		t.Fatalf("a cancel written with a capital: %+v %v", p, err)
	}
}

func heldDecision(validFor time.Duration) api.Decision {
	at := time.Date(2026, 11, 24, 9, 0, 0, 0, time.UTC)
	return api.Decision{
		Id: "dec_1", Verdict: api.VerdictRequireApproval,
		Proposal:   api.Proposal{Kind: api.ProposalKindOrder, ExpiresAt: at.Add(validFor)},
		Submission: &api.DecisionSubmission{ProposedAt: at, VenueMessage: &api.ProposalVenueMessage{}},
	}
}

// Only an order sent in one step, waiting for a person, with a deadline under
// seventy seconds is reported. Everything else is left alone, and so is a
// decision that lacks a field the check reads.
func TestTooShortForApproval(t *testing.T) {
	for _, c := range []struct {
		name   string
		change func(*api.Decision)
		short  bool
		secs   int
	}{
		{"60 s", func(d *api.Decision) {}, true, 60},
		{"1 s", func(d *api.Decision) { *d = heldDecision(time.Second) }, true, 1},
		{"69 s", func(d *api.Decision) { *d = heldDecision(69 * time.Second) }, true, 69},
		{"70 s: it can be sent if approved at once", func(d *api.Decision) { *d = heldDecision(70 * time.Second) }, false, 0},
		{"179 s: it can be sent if approved in time", func(d *api.Decision) { *d = heldDecision(179 * time.Second) }, false, 0},
		{"300 s", func(d *api.Decision) { *d = heldDecision(300 * time.Second) }, false, 0},
		{"allowed", func(d *api.Decision) { d.Verdict = api.VerdictAllow }, false, 0},
		{"blocked", func(d *api.Decision) { d.Verdict = api.VerdictBlock }, false, 0},
		{"a cancel", func(d *api.Decision) { d.Proposal.Kind = api.ProposalKindCancel }, false, 0},
		{"through the channel: no one-step message", func(d *api.Decision) { d.Submission.VenueMessage = nil }, false, 0},
		{"no submission", func(d *api.Decision) { d.Submission = nil }, false, 0},
		{"no proposal time", func(d *api.Decision) { d.Submission.ProposedAt = time.Time{} }, false, 0},
		{"no deadline", func(d *api.Decision) { d.Proposal.ExpiresAt = time.Time{} }, false, 0},
		{"a deadline before the proposal", func(d *api.Decision) { d.Proposal.ExpiresAt = d.Submission.ProposedAt.Add(-time.Second) }, false, 0},
	} {
		d := heldDecision(60 * time.Second)
		c.change(&d)
		validFor, short := TooShortForApproval(d)
		if short != c.short || int(validFor/time.Second) != c.secs {
			t.Errorf("%s: %v %s, want %v %d s", c.name, short, validFor, c.short, c.secs)
		}
	}
}

// The words name the order's own deadline, the seventy seconds and the three
// minutes to use, written out here so a change to a number shows.
func TestTooShortForApprovalMessage(t *testing.T) {
	want := "This order needs approval, and its deadline (60 s) is too short: an approved order is sent no sooner than 70 seconds after it was proposed, so this one will not be sent. Propose it again with a deadline of at least 180 seconds."
	if got := TooShortForApprovalMessage(60 * time.Second); got != want {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
	if strings.Contains(TooShortForApprovalMessage(45*time.Second), "(60 s)") {
		t.Fatal("the message does not carry the order's own deadline")
	}
}
