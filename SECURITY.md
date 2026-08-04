# Security policy

## Reporting a vulnerability

Report vulnerabilities privately via
[GitHub security advisories](../../security/advisories/new) rather than a
public issue. You should get a response within a week.

## Scope notes

Sophotron is a single-user MCP server intended to run locally over stdio for
interactive research. It is not designed for multi-tenant or network-exposed
deployment; reports assuming those deployments are still welcome but will be
triaged against the intended single-user model.

The server makes outbound requests to Semantic Scholar, OpenAlex, Unpaywall,
CrossRef, and the PhilPapers OAI endpoint, and writes downloaded papers and
caches to local disk. Anything that lets fetched remote content escape those
boundaries (path traversal from crafted metadata, command execution from
fetched text) is squarely in scope.
