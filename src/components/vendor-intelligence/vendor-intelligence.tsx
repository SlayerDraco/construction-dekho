'use client'

import { useState } from 'react'
import { CandidatesTab } from './candidates-tab'
import { DiscoveryTab } from './discovery-tab'
import { MappingsTab } from './mappings-tab'
import { OverviewTab } from './overview-tab'
import { SourcesTab } from './sources-tab'
import { Tabs, api, useAsync } from './shared'

type TabId = 'overview' | 'discovery' | 'candidates' | 'sources' | 'mappings'

export function VendorIntelligence() {
  const [tab, setTab] = useState<TabId>('overview')
  const [filter, setFilter] = useState<Record<string, string> | undefined>()
  const overview = useAsync(() => api('/api/admin/vendor-intelligence/overview'), [], 15_000)
  const review = (overview.data?.candidates as Record<string, number> | undefined)?.NEEDS_REVIEW

  return (
    <div className="space-y-6">
      <Tabs<TabId> value={tab} onChange={(t) => { setTab(t); setFilter(undefined) }} tabs={[
        { id: 'overview', label: 'Overview' }, { id: 'discovery', label: 'Discovery' }, { id: 'candidates', label: 'Candidates', badge: review },
        { id: 'sources', label: 'Sources' }, { id: 'mappings', label: 'Mappings' }]} />
      {tab === 'overview' && <OverviewTab onOpen={(t, f) => { setTab(t); setFilter(f) }} />}
      {tab === 'discovery' && <DiscoveryTab key={filter?.status} initialStatus={filter?.status} />}
      {tab === 'candidates' && <CandidatesTab key={filter?.status} initial={filter} />}
      {tab === 'sources' && <SourcesTab />}
      {tab === 'mappings' && <MappingsTab />}
    </div>
  )
}
