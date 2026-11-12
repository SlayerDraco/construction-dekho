/**
 * DEMO PIN reference rows. These exist only so the ₹0 demo can resolve a few PIN codes without a dataset import.
 * Coordinates are APPROXIMATE city-centre values, NOT official PIN-code centroids, and are flagged as fixtures.
 * For real use import a dataset you are licensed to use: `npm run db:import-pincodes -- <file.csv>`.
 */
export interface PincodeFixture {
  pincode: string; locality: string; city: string; district: string; state: string; latitude: number; longitude: number
}

export const PINCODE_FIXTURES: PincodeFixture[] = [
  { pincode: '141001', locality: 'Ludhiana (city centre)', city: 'Ludhiana', district: 'Ludhiana', state: 'Punjab', latitude: 30.901, longitude: 75.8573 },
  { pincode: '144001', locality: 'Jalandhar (city centre)', city: 'Jalandhar', district: 'Jalandhar', state: 'Punjab', latitude: 31.326, longitude: 75.5762 },
  { pincode: '160017', locality: 'Chandigarh (city centre)', city: 'Chandigarh', district: 'Chandigarh', state: 'Chandigarh', latitude: 30.7333, longitude: 76.7794 },
  { pincode: '560001', locality: 'Bengaluru (city centre)', city: 'Bengaluru', district: 'Bengaluru Urban', state: 'Karnataka', latitude: 12.9716, longitude: 77.5946 },
  { pincode: '400001', locality: 'Mumbai (city centre)', city: 'Mumbai', district: 'Mumbai City', state: 'Maharashtra', latitude: 19.076, longitude: 72.8777 },
  { pincode: '411001', locality: 'Pune (city centre)', city: 'Pune', district: 'Pune', state: 'Maharashtra', latitude: 18.5204, longitude: 73.8567 },
  { pincode: '110001', locality: 'New Delhi (city centre)', city: 'New Delhi', district: 'New Delhi', state: 'Delhi', latitude: 28.6139, longitude: 77.209 },
]

export const PINCODE_FIXTURE_SOURCE = 'demo_fixture'
export const PINCODE_FIXTURE_LICENCE_NOTE = 'DEMO FIXTURE: approximate city-centre coordinates, not an official PIN dataset.'
