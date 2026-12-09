# Security

pi-sandbox is a security boundary, so a way around it is a vulnerability:
running code or reaching files, credentials or hosts the policy should deny,
writing protected paths, or starting Pi without the sandbox when it should
refuse.

Please report it privately through
[GitHub's private vulnerability reporting](https://github.com/andeki92/pi-sandbox/security/advisories/new),
not in a public issue. Include the version (`git describe`), the OS, and steps
to reproduce. Everything else — bugs, ideas, questions — is welcome as an issue.

The limits listed under "What it doesn't protect" in the README are known and
not vulnerabilities in themselves.
