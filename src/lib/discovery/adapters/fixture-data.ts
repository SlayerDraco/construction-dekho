/**
 * DEMO DATA. Every record here is synthetic. Names carry a "(Demo)" suffix, websites use the reserved `.example`
 * TLD, phone numbers are non-routable (leading zeros), and coordinates are invented offsets around the PIN
 * reference points. None of these are real businesses and they must never be presented as discovered businesses.
 *
 * The set deliberately includes the cases the pipeline must handle:
 *  - clean records that should auto-publish
 *  - an exact duplicate (same phone) and a near-duplicate that must NOT be merged on name alone
 *  - records missing contact/address (review), an unmapped category (review), an irrelevant category (reject)
 *  - an invalid record (no name), and records outside the 50 km radius
 */
import type { RawSourceRecord } from '../normalize'

export interface FixtureRecord extends RawSourceRecord {
  /** Free-text tags a keyword search would hit (simulates a text-search source). */
  tags?: string[]
}

interface Spec {
  id: string; name: string | null; cat: string[]; lat: number | null; lng: number | null
  pin?: string; city?: string; state?: string; locality?: string; line1?: string
  phone?: string; web?: boolean; tags?: string[]
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

function make(s: Spec): FixtureRecord {
  return {
    externalId: s.id,
    name: s.name,
    description: s.name ? `Synthetic demo record for ${s.name.replace(' (Demo)', '')}. Not a real business.` : null,
    phone: s.phone ?? null,
    website: s.web && s.name ? `https://demo-${slug(s.name.replace(' (Demo)', ''))}.example` : null,
    address: { line1: s.line1 ?? null, locality: s.locality ?? null, city: s.city ?? null, state: s.state ?? null, pincode: s.pin ?? null },
    latitude: s.lat, longitude: s.lng,
    categories: s.cat,
    tags: s.tags ?? [],
    payload: { demo: true, id: s.id },
  }
}

const LDH = { city: 'Ludhiana', state: 'Punjab', pin: '141001' }
const JAL = { city: 'Jalandhar', state: 'Punjab', pin: '144001' }
const BLR = { city: 'Bengaluru', state: 'Karnataka', pin: '560001' }
const PUN = { city: 'Pune', state: 'Maharashtra', pin: '411001' }

export const FIXTURE_RECORDS: FixtureRecord[] = ([
  // ---- Ludhiana: electricians ----
  { id: 'demo-ldh-001', name: 'Greenfield Electricals (Demo)', cat: ['electrical_contractor'], lat: 30.9035, lng: 75.8601, ...LDH, locality: 'Model Town', line1: 'Demo Address 1, Model Town', phone: '+91 00000 00101', web: true },
  { id: 'demo-ldh-002', name: 'Apex Sparks Wiring Works (Demo)', cat: ['electrical_contractor'], lat: 30.8962, lng: 75.8493, ...LDH, locality: 'Sarabha Nagar', line1: 'Demo Address 2, Sarabha Nagar', phone: '+91 00000 00102', web: true },
  { id: 'demo-ldh-003', name: 'Metro Power Services (Demo)', cat: ['electrical_contractor', 'solar_installer'], lat: 30.9121, lng: 75.8702, ...LDH, locality: 'Civil Lines', line1: 'Demo Address 3, Civil Lines', phone: '+91 00000 00103' },
  // exact duplicate of 001: same phone, spelling differs, listed from a second angle
  { id: 'demo-ldh-004', name: 'Green Field Electrical (Demo)', cat: ['electrical_contractor'], lat: 30.9036, lng: 75.8602, ...LDH, locality: 'Model Town', line1: 'Demo Address 1, Model Town', phone: '+91 00000 00101' },
  // near-duplicate by NAME ONLY: similar name, different phone, different place. Must stay a separate business.
  { id: 'demo-ldh-005', name: 'Greenfield Electronics Hub (Demo)', cat: ['electrical_contractor'], lat: 30.9702, lng: 75.9301, ...LDH, locality: 'Dugri', line1: 'Demo Address 5, Dugri', phone: '+91 00000 00105', web: true },
  // trade word shared but different business: must NOT be treated as a duplicate of 002
  { id: 'demo-ldh-006', name: 'Verma Wiring Works (Demo)', cat: ['electrical_contractor'], lat: 30.8841, lng: 75.8302, ...LDH, locality: 'BRS Nagar', line1: 'Demo Address 6, BRS Nagar', phone: '+91 00000 00106', web: true },
  // missing contact -> review
  { id: 'demo-ldh-007', name: 'Sunrise Electrical Solutions (Demo)', cat: ['electrical_contractor'], lat: 30.9201, lng: 75.8101, ...LDH, locality: 'Ferozepur Road' },
  // ---- Ludhiana: plumbers ----
  { id: 'demo-ldh-010', name: 'Rapid Flow Plumbing (Demo)', cat: ['plumbing_service'], lat: 30.9002, lng: 75.8555, ...LDH, locality: 'Ghumar Mandi', line1: 'Demo Address 10, Ghumar Mandi', phone: '+91 00000 00110', web: true },
  { id: 'demo-ldh-011', name: 'City Pipe Fitters (Demo)', cat: ['plumbing_service'], lat: 30.9188, lng: 75.8803, ...LDH, locality: 'Pakhowal Road', line1: 'Demo Address 11, Pakhowal Road', phone: '+91 00000 00111' },
  { id: 'demo-ldh-012', name: 'Blue Drop Sanitary Works (Demo)', cat: ['plumbing_service'], lat: 30.8777, lng: 75.8401, ...LDH, locality: 'Haibowal', line1: 'Demo Address 12, Haibowal', phone: '+91 00000 00112', web: true },
  // ---- Ludhiana: painters (one source category maps to two CD categories) ----
  { id: 'demo-ldh-020', name: 'Colour Canvas Painters (Demo)', cat: ['paint_contractor'], lat: 30.9055, lng: 75.8666, ...LDH, locality: 'Sarabha Nagar', line1: 'Demo Address 20, Sarabha Nagar', phone: '+91 00000 00120', web: true },
  { id: 'demo-ldh-021', name: 'Prime Coat Painting (Demo)', cat: ['paint_contractor'], lat: 30.8933, lng: 75.8999, ...LDH, locality: 'Focal Point', line1: 'Demo Address 21, Focal Point', phone: '+91 00000 00121' },
  // ---- Ludhiana: materials and trades ----
  { id: 'demo-ldh-030', name: 'Northern Steel & Cement Depot (Demo)', cat: ['steel_dealer', 'cement_dealer'], lat: 30.9301, lng: 75.8901, ...LDH, locality: 'Focal Point', line1: 'Demo Address 30, Focal Point', phone: '+91 00000 00130', web: true },
  { id: 'demo-ldh-031', name: 'Hardware House (Demo)', cat: ['hardware_shop'], lat: 30.9011, lng: 75.8588, ...LDH, locality: 'Chaura Bazaar', line1: 'Demo Address 31, Chaura Bazaar', phone: '+91 00000 00131' },
  { id: 'demo-ldh-032', name: 'Tile Gallery (Demo)', cat: ['tile_shop'], lat: 30.9144, lng: 75.8444, ...LDH, locality: 'Ferozepur Road', line1: 'Demo Address 32, Ferozepur Road', phone: '+91 00000 00132', web: true },
  { id: 'demo-ldh-033', name: 'Foundation Stone Builders (Demo)', cat: ['civil_contractor'], lat: 30.9099, lng: 75.8777, ...LDH, locality: 'Civil Lines', line1: 'Demo Address 33, Civil Lines', phone: '+91 00000 00133', web: true },
  { id: 'demo-ldh-034', name: 'Studio Nine Architects (Demo)', cat: ['architect_office'], lat: 30.9045, lng: 75.8644, ...LDH, locality: 'Model Town', line1: 'Demo Address 34, Model Town', phone: '+91 00000 00134', web: true },
  { id: 'demo-ldh-035', name: 'Heartwood Carpentry Works (Demo)', cat: ['carpentry_works'], lat: 30.8888, lng: 75.8700, ...LDH, locality: 'Dugri Road', line1: 'Demo Address 35, Dugri Road', phone: '+91 00000 00135' },
  { id: 'demo-ldh-036', name: 'Sunbeam Solar Installers (Demo)', cat: ['solar_installer'], lat: 30.9255, lng: 75.8522, ...LDH, locality: 'Sidhwan Canal Road', line1: 'Demo Address 36', phone: '+91 00000 00136', web: true },
  { id: 'demo-ldh-037', name: 'WatchTower CCTV Solutions (Demo)', cat: ['cctv_security'], lat: 30.9066, lng: 75.8611, ...LDH, locality: 'Model Town', line1: 'Demo Address 37, Model Town', phone: '+91 00000 00137', web: true },
  { id: 'demo-ldh-038', name: 'DryGuard Waterproofing (Demo)', cat: ['waterproofing_service'], lat: 30.8999, lng: 75.8800, ...LDH, locality: 'Haibowal', line1: 'Demo Address 38, Haibowal', phone: '+91 00000 00138' },
  // ---- Ludhiana: bad / odd records ----
  { id: 'demo-ldh-090', name: null, cat: ['electrical_contractor'], lat: 30.9, lng: 75.85, ...LDH, phone: '+91 00000 00190' },
  { id: 'demo-ldh-091', name: 'Spice Route Restaurant (Demo)', cat: ['restaurant'], lat: 30.9031, lng: 75.8591, ...LDH, locality: 'Model Town', line1: 'Demo Address 91', phone: '+91 00000 00191', web: true, tags: ['electrician'] },
  { id: 'demo-ldh-092', name: 'Electro Beats Dance Studio (Demo)', cat: ['dance_studio'], lat: 30.9081, lng: 75.8681, ...LDH, locality: 'Civil Lines', phone: '+91 00000 00192', tags: ['electrician', 'plumber'] },
  { id: 'demo-ldh-093', name: 'All-Rounder Home Services (Demo)', cat: ['general_services'], lat: 30.9120, lng: 75.8580, ...LDH, locality: 'Sarabha Nagar', line1: 'Demo Address 93', phone: '+91 00000 00193', web: true, tags: ['electrician', 'plumber', 'painter'] },
  { id: 'demo-ldh-094', name: 'EV Point Scooters (Demo)', cat: ['electric_vehicle_dealer'], lat: 30.9001, lng: 75.8510, ...LDH, locality: 'Ferozepur Road', line1: 'Demo Address 94', phone: '+91 00000 00194', tags: ['electrician'] },
  { id: 'demo-ldh-095', name: 'Quick Fix Electricals (Demo)', cat: ['electrical_contractor'], lat: null, lng: null, locality: 'Ludhiana', city: 'Ludhiana', state: 'Punjab', phone: '+91 00000 00195' },
  // ---- Jalandhar: about 54 km from the Ludhiana reference point (outside 50 km, inside the source's soft bias zone) ----
  { id: 'demo-jal-001', name: 'Doaba Electrical Works (Demo)', cat: ['electrical_contractor'], lat: 31.3301, lng: 75.5801, ...JAL, locality: 'Model Town', line1: 'Demo Address J1', phone: '+91 00000 00201', web: true },
  { id: 'demo-jal-002', name: 'Jalandhar Pipe & Plumbing (Demo)', cat: ['plumbing_service'], lat: 31.3199, lng: 75.5711, ...JAL, locality: 'Nakodar Road', line1: 'Demo Address J2', phone: '+91 00000 00202' },
  { id: 'demo-jal-003', name: 'Punjab Paints & Coatings (Demo)', cat: ['paint_contractor'], lat: 31.3350, lng: 75.5900, ...JAL, locality: 'Civil Lines', line1: 'Demo Address J3', phone: '+91 00000 00203', web: true },
  { id: 'demo-jal-004', name: 'Cantt Hardware Mart (Demo)', cat: ['hardware_shop'], lat: 31.3101, lng: 75.5811, ...JAL, locality: 'Cantt', line1: 'Demo Address J4', phone: '+91 00000 00204' },
  // ---- Bengaluru ----
  { id: 'demo-blr-001', name: 'BrightSpark Electricals (Demo)', cat: ['electrical_contractor'], lat: 12.9741, lng: 77.5981, ...BLR, locality: 'MG Road', line1: 'Demo Address B1', phone: '+91 00000 00301', web: true },
  { id: 'demo-blr-002', name: 'Silicon City Plumbing (Demo)', cat: ['plumbing_service'], lat: 12.9688, lng: 77.5902, ...BLR, locality: 'Shivajinagar', line1: 'Demo Address B2', phone: '+91 00000 00302', web: true },
  { id: 'demo-blr-003', name: 'Garden City Interiors (Demo)', cat: ['interior_studio'], lat: 12.9799, lng: 77.6001, ...BLR, locality: 'Richmond Town', line1: 'Demo Address B3', phone: '+91 00000 00303', web: true },
  { id: 'demo-blr-004', name: 'Namma Ready Mix (Demo)', cat: ['ready_mix'], lat: 12.9602, lng: 77.5801, ...BLR, locality: 'Lalbagh', line1: 'Demo Address B4', phone: '+91 00000 00304' },
  { id: 'demo-blr-005', name: 'CoolAir HVAC Services (Demo)', cat: ['ac_service'], lat: 12.9755, lng: 77.5899, ...BLR, locality: 'Ashok Nagar', line1: 'Demo Address B5', phone: '+91 00000 00305', web: true },
  { id: 'demo-blr-006', name: 'Lakeview Landscaping (Demo)', cat: ['landscaping_service'], lat: 12.9811, lng: 77.6101, ...BLR, locality: 'Ulsoor', line1: 'Demo Address B6', phone: '+91 00000 00306' },
  // ---- Pune ----
  { id: 'demo-pun-001', name: 'Deccan Wiring Works (Demo)', cat: ['electrical_contractor'], lat: 18.5230, lng: 73.8601, ...PUN, locality: 'Shivajinagar', line1: 'Demo Address P1', phone: '+91 00000 00401', web: true },
  { id: 'demo-pun-002', name: 'Sahyadri Surveyors (Demo)', cat: ['surveyor_office'], lat: 18.5188, lng: 73.8511, ...PUN, locality: 'Camp', line1: 'Demo Address P2', phone: '+91 00000 00402' },
  { id: 'demo-pun-003', name: 'Peshwa Aluminium Windows (Demo)', cat: ['aluminium_windows'], lat: 18.5301, lng: 73.8701, ...PUN, locality: 'Kothrud', line1: 'Demo Address P3', phone: '+91 00000 00403', web: true },
] as Spec[]).map(make)

/** Source category code -> ConstructionDekho category slug(s). Seeded into business_category_external_mappings ('demo_fixture'). */
export const FIXTURE_CATEGORY_MAPPINGS: Record<string, string[]> = {
  electrical_contractor: ['electrician'],
  plumbing_service: ['plumber'],
  paint_contractor: ['interior-painting', 'exterior-painting'],
  steel_dealer: ['steel-tmt-supplier'],
  cement_dealer: ['cement-supplier'],
  hardware_shop: ['hardware-store'],
  tile_shop: ['tiles-showroom'],
  civil_contractor: ['general-contractor'],
  architect_office: ['architect'],
  carpentry_works: ['carpenter-woodwork'],
  solar_installer: ['solar-panel-installation'],
  cctv_security: ['cctv-installation'],
  waterproofing_service: ['waterproofing-contractor'],
  interior_studio: ['interior-designer'],
  ready_mix: ['ready-mix-concrete'],
  ac_service: ['air-conditioning-installation'],
  landscaping_service: ['landscaping-gardening'],
  surveyor_office: ['land-surveyor'],
  aluminium_windows: ['windows-upvc-aluminium'],
}

/** Source codes that are not construction at all. The adapter descriptor lists these so they are rejected, not reviewed. */
export const FIXTURE_IRRELEVANT_CODES = ['restaurant', 'dance_studio', 'salon', 'clothing_store', 'school']
