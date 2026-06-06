/**
 * Shared types for PhilPapers MCP server
 */

export interface Category {
  id: string;
  name: string;
  description?: string;
  paperCount?: number;
  children?: Category[];
}

export interface Paper {
  id: string;
  title: string;
  authors: string[];
  year?: number;
  abstract?: string;
  categories?: string[];
  url?: string;
  doi?: string;
  openAccessUrl?: string;
}

export interface SearchFilters {
  query: string;
  categoryId?: string;
  author?: string;
  yearFrom?: number;
  yearTo?: number;
  limit?: number;
}

export interface TaxonomyCache {
  categories: Category[];
  lastUpdated: string;
}

/**
 * PhilPapers JSON API response types (based on research)
 */
export interface PhilPapersApiCategory {
  ID: string;
  NAME: string;
  DESCRIPTION?: string;
  ITEM_CNT?: number;
  children?: PhilPapersApiCategory[];
}

export interface PhilPapersApiResponse<T> {
  status: 'ok' | 'error';
  data?: T;
  error?: string;
}
