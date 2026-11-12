import type { SourceAdapter } from './types'

export class AdapterRegistry {
  private adapters = new Map<string, SourceAdapter>()
  register(adapter: SourceAdapter): this { this.adapters.set(adapter.descriptor.key, adapter); return this }
  get(key: string): SourceAdapter | null { return this.adapters.get(key) ?? null }
  list(): SourceAdapter[] { return [...this.adapters.values()] }
}
