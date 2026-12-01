package signer

import (
	"fmt"
	"time"

	"github.com/mishmar-io/mishmar/api"
)

// The deadline a proposal gets when its caller names none. An order's leaves
// a person time to approve it when a rule asks for approval; a cancel never
// waits for a person and keeps a minute. A deadline the caller names is used
// as given.
const (
	DefaultOrderDeadline  = 5 * time.Minute
	DefaultCancelDeadline = time.Minute
)

const (
	// ApprovedSentAfter is the soonest an approved order that was sent in
	// one step goes to the venue, counted from when it was proposed, on the
	// venue where that is soonest. An order of that kind with a shorter
	// deadline is never sent once a rule asks a person for it.
	ApprovedSentAfter = 70 * time.Second
	// ApprovalDeadline is the deadline to give an order that may need
	// approval, on any venue. The engine names the same three minutes.
	ApprovalDeadline = 3 * time.Minute
)

// TooShortForApproval reads a decision the engine returned and says whether
// it is for an order sent in one step that now waits for a person with a
// deadline so short that it cannot be sent whatever the person does, and
// how long that deadline was. It reads the decision alone: the verdict, the
// one-step message, and the two times the engine recorded for the proposal
// (never this machine's clock). A decision that lacks any of them, a cancel,
// an order signed through the channel, and an order whose deadline leaves
// any room for an approval are never reported. It is a convenience for the
// caller, who is told at once instead of when the approval comes too late.
// Nothing is sent again on its account: the caller proposes again.
func TooShortForApproval(d api.Decision) (time.Duration, bool) {
	if d.Verdict != api.VerdictRequireApproval || d.Proposal.Kind != api.ProposalKindOrder {
		return 0, false
	}
	if d.Submission == nil || d.Submission.VenueMessage == nil {
		return 0, false
	}
	if d.Submission.ProposedAt.IsZero() || d.Proposal.ExpiresAt.IsZero() {
		return 0, false
	}
	validFor := d.Proposal.ExpiresAt.Sub(d.Submission.ProposedAt)
	if validFor <= 0 || validFor >= ApprovedSentAfter {
		return 0, false
	}
	return validFor, true
}

// TooShortForApprovalMessage is what a caller is told about such an order.
func TooShortForApprovalMessage(validFor time.Duration) string {
	return fmt.Sprintf("This order needs approval, and its deadline (%d s) is too short: an approved order is sent no sooner than %d seconds after it was proposed, so this one will not be sent. Propose it again with a deadline of at least %d seconds.",
		int(validFor/time.Second), int(ApprovedSentAfter/time.Second), int(ApprovalDeadline/time.Second))
}
