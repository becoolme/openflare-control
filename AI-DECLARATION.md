# AI declaration

OpenFlare is developed with AI coding assistants. This document says where AI
is used, how much, and which checks apply. It follows the spirit of the
[AI declaration](https://ai-declaration.md/) format used by other open-source
infrastructure projects.

## Where AI is used

| Area           | Involvement | What that means here                                                                                                            |
| -------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Design         | Pair        | Maintainers set scope and the main decisions. AI is used to explore alternatives, draft design documents and review trade-offs. |
| Implementation | Assisted    | AI writes part of the code and tests from a described change; a human maintainer reviews, corrects and merges it.               |
| Testing        | Assisted    | AI drafts unit, contract and end-to-end cases; maintainers decide which cases matter and keep them honest.                      |
| Documentation  | Assisted    | AI drafts reference pages, release notes and issue text; maintainers edit for accuracy and tone.                                |
| Review         | Pair        | Every pull request is reviewed by a maintainer. AI-assisted review is additional, never the only review.                        |
| Deployment     | Assisted    | Release automation, image pinning and upgrade checks are maintained with AI help; a human cuts the release.                     |

Levels: _Hint_ (AI suggests, a person does the work), _Assisted_ (AI does part,
a person most), _Pair_ (about half each), _Generated_ (a person directs and
reviews, AI writes it).

## How AI-assisted changes are checked

AI-written changes are held to the same bar as any other change:

- work lands through a pull request; required CI checks must pass;
- unit, property, contract, conformance and e2e tests cover the behaviour;
- the release security gate runs the authorization matrix, static invariants,
  execution/proxy isolation and dependency audit before publication;
- a human maintainer reviews the diff, the tests and the operational impact;
- security-sensitive changes update the authorization inventory and the
  [security assurance case](docs/security/assurance-case.md).

Nothing reaches `main` solely because an AI generated it. A maintainer remains
responsible for every merged change, including its tests, its failure modes and
its documentation.

## Disclosure in contributions

If AI wrote a significant part of a contribution, say so in the pull request
description. This is a disclosure, not a disqualifier. The contributor is
responsible for the code, its license compatibility and its behaviour.

## Other AI use

- Issue triage and draft responses may be AI-assisted; a maintainer sends them.
- Demo data and screenshots are synthetic or scrubbed of real tenant data.
- AI is not used to approve releases, sign artifacts or make security
  disclosure decisions. Those remain human decisions.

## Questions

Open an issue or a discussion. For security reports, use the private channel in
[SECURITY.md](SECURITY.md).
