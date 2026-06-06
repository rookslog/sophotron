# Semantic Scholar Adapter Design

**Based on**: RES-2026-01-22-002-semantic-scholar-api.md
**Date**: 2026-01-22

## API Endpoints Used

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/graph/v1/paper/search` | GET | Relevance search (max 1000 results) |
| `/graph/v1/paper/{paper_id}` | GET | Paper details |
| `/graph/v1/paper/{paper_id}/citations` | GET | Papers that cite this paper |
| `/graph/v1/paper/{paper_id}/references` | GET | Papers this paper cites |
| `/recommendations/v1/papers` | POST | Similar papers |

## Types

```typescript
interface SemanticScholarPaper {
  id: string;                        // paperId
  title: string;
  authors: string[];
  year?: number;
  abstract?: string;
  citationCount?: number;
  influentialCitationCount?: number;
  tldr?: string;                     // AI-generated summary
  fieldsOfStudy?: string[];
  url?: string;
  openAccessPdfUrl?: string;
  doi?: string;
}

interface SearchOptions {
  query: string;
  fieldsOfStudy?: string;            // e.g., "Philosophy"
  yearFrom?: number;
  yearTo?: number;
  minCitationCount?: number;
  openAccessOnly?: boolean;
  limit?: number;                    // default 10, max 100
  offset?: number;
}

interface SearchResult {
  papers: SemanticScholarPaper[];
  total: number;
  offset: number;
  error?: string;
}
```

## Functions

### searchSemanticScholar(options: SearchOptions): Promise<SearchResult>

Search for papers by keyword.

**API Call**:
```
GET https://api.semanticscholar.org/graph/v1/paper/search
  ?query={query}
  &fields=paperId,title,authors,year,abstract,citationCount,influentialCitationCount,tldr,fieldsOfStudy,url,openAccessPdf,externalIds
  &fieldsOfStudy={fieldsOfStudy}
  &year={yearFrom}-{yearTo}
  &minCitationCount={minCitationCount}
  &openAccessPdf={openAccessOnly}
  &limit={limit}
  &offset={offset}
```

**Headers**:
- `x-api-key: {SEMANTIC_SCHOLAR_API_KEY}` (if available)

### getSemanticScholarPaper(paperId: string): Promise<SemanticScholarPaper | null>

Get details for a single paper.

**API Call**:
```
GET https://api.semanticscholar.org/graph/v1/paper/{paperId}
  ?fields=paperId,title,authors,year,abstract,citationCount,influentialCitationCount,referenceCount,tldr,fieldsOfStudy,url,openAccessPdf,externalIds
```

### getRelatedPapers(paperId: string, limit?: number): Promise<SemanticScholarPaper[]>

Get papers similar to a given paper (recommendations).

**API Call**:
```
GET https://api.semanticscholar.org/recommendations/v1/papers/{paperId}/
  ?fields=paperId,title,authors,year,abstract,citationCount
  &limit={limit}
```

### getCitations(paperId: string, limit?: number): Promise<SemanticScholarPaper[]>

Get papers that cite this paper.

**API Call**:
```
GET https://api.semanticscholar.org/graph/v1/paper/{paperId}/citations
  ?fields=paperId,title,authors,year,citationCount
  &limit={limit}
```

### getReferences(paperId: string, limit?: number): Promise<SemanticScholarPaper[]>

Get papers this paper references.

**API Call**:
```
GET https://api.semanticscholar.org/graph/v1/paper/{paperId}/references
  ?fields=paperId,title,authors,year,citationCount
  &limit={limit}
```

## Rate Limiting

- Unauthenticated: 5000 requests / 5 minutes (shared pool)
- Authenticated: 1 RPS dedicated

**Strategy**:
- Check for `SEMANTIC_SCHOLAR_API_KEY` env var
- Include backoff on 429 responses
- Log rate limit warnings

## Error Handling

| Error | Response |
|-------|----------|
| Network error | Return empty result with error message |
| 404 | Return null (paper not found) |
| 429 | Return empty result with rate limit error |
| 5xx | Return empty result with server error |

## Mapping to MCP Tools

| Adapter Function | MCP Tool |
|------------------|----------|
| searchSemanticScholar | `semantic_scholar_search` |
| getSemanticScholarPaper | `semantic_scholar_get_paper` |
| getRelatedPapers | `semantic_scholar_related` |
| getCitations | `semantic_scholar_citations` |
| getReferences | `semantic_scholar_references` |
