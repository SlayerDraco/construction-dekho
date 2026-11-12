import { FixtureAdapter } from './fixture'
import { GooglePlacesAdapter } from './google-places'
import { OsmExtractAdapter } from './osm-extract'
import { AdapterRegistry } from './registry'

export function createDefaultRegistry(env: Record<string, string | undefined> = process.env): AdapterRegistry {
  return new AdapterRegistry().register(new FixtureAdapter()).register(new OsmExtractAdapter(env)).register(new GooglePlacesAdapter(env))
}

export { AdapterRegistry } from './registry'
export type { SourceAdapter, SearchRequest, SearchPage, AdapterDescriptor } from './types'
