//go:build !unix

package signer

// No Unix modes or owners to look at here.
func fileWarning(string) string { return "" }
