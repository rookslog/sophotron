# Philosophy Papers MCP Server

An MCP server for searching and retrieving philosophy papers using a hybrid Semantic Scholar + PhilArchive approach.

## Architecture

```
User Query
    │
    ▼
┌─────────────────────────────────────────┐
│  Philosophy Papers MCP Server           │
│                                         │
│  Search/Metadata ──▶ Semantic Scholar   │
│  Citations ────────▶ Semantic Scholar   │
│  Related Papers ───▶ Semantic Scholar   │
│                                         │
│  PDF Access:                            │
│    1. S2 openAccessPdf (if available)   │
│    2. PhilArchive fuzzy match fallback  │
└─────────────────────────────────────────┘
```

**Why hybrid?**
- **Semantic Scholar**: Better API, DOIs, citation data, SPECTER embeddings, 414k philosophy papers
- **PhilArchive**: 118k philosophy-specific open access PDFs

## Installation

```bash
npm install
npm run build
```

## Configuration

Create a `.env` file (optional):

```bash
# Optional: Higher rate limits with API key
SEMANTIC_SCHOLAR_API_KEY=your_key_here
```

Without an API key, you get 5000 requests per 5 minutes (shared pool).

## Tools

| Tool | Description |
|------|-------------|
| `search_papers` | Search papers via Semantic Scholar |
| `get_paper` | Get paper details by ID (S2, DOI, or PhilArchive) |
| `get_citations` | Get papers citing a paper |
| `get_references` | Get papers a paper cites |
| `get_related` | Get similar papers (SPECTER-based) |
| `get_pdf` | Get PDF URL (S2 or PhilArchive fallback) |
| `search_philarchive` | Search local PhilArchive cache |
| `harvest_philarchive` | Update PhilArchive cache from OAI-PMH |
| `get_cache_stats` | View cache statistics |

## Usage with Claude Code

Add to your Claude Code MCP settings (`~/.claude/settings.json`):

```json
{
  "mcpServers": {
    "philosophy-papers": {
      "command": "node",
      "args": ["/path/to/philpapers-mcp/dist/index.js"],
      "env": {
        "SEMANTIC_SCHOLAR_API_KEY": "your-key-optional"
      }
    }
  }
}
```

## Usage Examples

### Search for papers
```json
{
  "tool": "search_papers",
  "arguments": {
    "query": "epistemology belief revision",
    "fields_of_study": "Philosophy",
    "limit": 5
  }
}
```

### Get paper by DOI
```json
{
  "tool": "get_paper",
  "arguments": {
    "paper_id": "10.2307/2183914"
  }
}
```

### Get PDF for a paper
```json
{
  "tool": "get_pdf",
  "arguments": {
    "paper_id": "10.2307/2183914"
  }
}
```

Response includes `pdfSource: "semantic_scholar"` or `"philarchive"` indicating where the PDF came from.

### Get citations
```json
{
  "tool": "get_citations",
  "arguments": {
    "paper_id": "10.2307/2183914",
    "limit": 20
  }
}
```

### Find related papers
```json
{
  "tool": "get_related",
  "arguments": {
    "paper_id": "10.2307/2183914",
    "limit": 10
  }
}
```

### Harvest PhilArchive (build PDF cache)
```json
{
  "tool": "harvest_philarchive",
  "arguments": {
    "max_records": 1000
  }
}
```

Run periodically to build up the local PhilArchive cache for better PDF coverage.

## Cross-Referencing

When S2 doesn't have an open access PDF, the server attempts to find the paper in PhilArchive using fuzzy title+author matching:

1. Normalize titles (lowercase, remove punctuation)
2. Compare first authors (Levenshtein distance)
3. Check year match
4. Accept matches with confidence > 0.85

Match results include confidence scores so you can verify uncertain matches.

## Rate Limits

| Source | Limit | Implementation |
|--------|-------|----------------|
| Semantic Scholar | 5000 req / 5 min | Returns error on 429, retry later |
| PhilArchive OAI | 2 req/sec | Built-in 500ms delay |

## Data Storage

```
data/
├── philarchive-cache.json    # Harvested PhilArchive records
└── crossref-cache.json       # S2 ↔ PhilArchive mappings
```

## Project Structure

```
src/
├── index.ts                  # MCP server entry point
├── types.ts                  # Shared TypeScript types
├── adapters/
│   ├── semantic-scholar.ts   # S2 API adapter
│   └── philarchive.ts        # PhilArchive OAI-PMH adapter
├── services/
│   └── crossref.ts           # Cross-referencing logic
├── utils/
│   └── fuzzy-match.ts        # Title/author matching
└── tools/                    # Legacy (deprecated)
```

## Development

```bash
# Build
npm run build

# Type check
npm run typecheck

# Run tests
npm test

# Watch mode
npm run dev
```

## Research Background

This server is based on empirical research:
- Semantic Scholar has 414k philosophy papers with good metadata
- PhilArchive OAI-PMH works but lacks DOIs in metadata
- Fuzzy title matching achieves ~85% accuracy for cross-referencing
- ~30-50% of S2 papers have open access PDFs

See `docs/research/reports/` for detailed research reports.

## License

MIT
