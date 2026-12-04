package signer

// FileWarning says what is wrong with the config file at path, a file that
// holds this agent's key and its halves of the trading keys: other users of
// the machine can read or write it, or it belongs to another user. The answer
// names the path, what is wrong and what to do about it (the chmod, for an
// open mode), or "" when nothing is, when the file cannot be stat'ed (Load says so
// itself) and on systems without Unix modes. It is a warning, not a refusal:
// a file mounted read-only from a secret store or a container volume may
// carry a mode its user cannot change. The commands that start a signer from
// the file print it once as they start; Load does not.
func FileWarning(path string) string { return fileWarning(path) }
