# Security policy

TexFleet runs LaTeX, pandoc and typst on files its users upload, clones git
repositories on their behalf, and hands agents tokens that can write to a
project. A vulnerability in any of that can matter to the people running an
instance, so please report one privately rather than in a public issue.

## Supported versions

TexFleet has no maintained release branches. Security fixes land on `master`
and in the next tagged release, and only the latest release and `master` are
supported. If you run an older checkout, the fix is to update.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: open the repository's
**Security** tab and choose **Report a vulnerability**
(<https://github.com/umatter/texfleet/security/advisories/new>). The report is
visible only to you and the maintainer until an advisory is published.

Please do not open a public issue, pull request or discussion for a
vulnerability, and do not test against an instance you do not run yourself.

A useful report includes:

- what an attacker can do, and what they need first (an account, project
  membership, an agent token and its scopes, or nothing at all);
- the steps or a small script that reproduces it, against a local instance
  started from a named commit;
- the configuration that matters: storage backend (SQLite or Postgres), the
  `compile sandbox:` line the server prints at startup, any `TEXFLEET_*`
  variables you set, and whether it runs behind a proxy or in Docker;
- for a compile issue, the root file's format (`.tex`, `.md` or `.typ`) and
  the versions of the toolchain involved.

## What to expect

This is a project maintained in spare time, not a product with a security
team, so there are no guaranteed response times. What you can expect:

- an acknowledgement once the report has been read, usually within a couple
  of weeks;
- a frank assessment, including "this is working as documented" when it is;
- a fix developed in a private fork where that is warranted, with a
  regression check added to the test suite, and credit in the advisory unless
  you prefer otherwise;
- coordination on disclosure: please allow a reasonable time for a fix before
  publishing details, and say if you have a date in mind.

## Scope

[Security & deployment](docs/security-deployment.md) is the threat model: what
an instance protects, how, and what it assumes about the operator. Its section
[Before you put it on the public internet](docs/security-deployment.md#before-you-put-it-on-the-public-internet)
lists what is deliberately **not** built (email verification, a second factor,
alerting, step-up authentication). A report that one of those is missing is
not a vulnerability; a way around something the page says *is* in place is
exactly what this policy is for.

Examples of what is in scope: escaping the compile sandbox or reading files
outside a project; acting on a project you are not a member of; an agent
token doing more than its scopes allow; bypassing the SSRF gate on git URLs;
leaking stored git credentials, session cookies or tokens; denial of service
that one unprivileged request can cause (a quadratic parser, an unbounded
read). Settings an operator opts into and the docs describe as unsafe on a
shared machine, such as `TEXFLEET_ALLOW_FILE_IMPORT=1` or
`TEXFLEET_SANDBOX=0`, are out of scope when used as documented.
