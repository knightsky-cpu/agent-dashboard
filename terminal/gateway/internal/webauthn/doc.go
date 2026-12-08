// Package webauthn verifies none-attestation, ES256 WebAuthn ceremonies using
// only public material. It performs no I/O and keeps no mutable ceremony state.
// The caller must issue and atomically consume single-use challenges bound to
// the ceremony and session, and persist verified credential and counter state.
//
// Compatibility limit: strict canonical CBOR, exact COSE fields and rejection
// of authenticator extensions have not yet been tried against a real Apple
// passkey. Before shipping, the lead must run a real Safari registration and
// assertion on the configured HTTPS origin. Synthetic tests do not settle this.
package webauthn
