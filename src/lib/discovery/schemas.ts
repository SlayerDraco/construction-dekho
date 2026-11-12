import { z } from 'zod'
import { PIN_REGEX } from './geo'
import { MAX_RADIUS_KM } from './types'

const id = z.string().uuid()
const page = { page: z.coerce.number().int().min(1).max(10000).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) }
const reason = z.string().trim().min(3, 'A reason of at least 3 characters is required').max(500)
const pin = z.string().trim().regex(PIN_REGEX, 'PIN code must be 6 digits and not start with 0')
const radius = z.coerce.number().min(1).max(MAX_RADIUS_KM)

export const PERMITTED_FIELD_VOCAB = ['*', 'name', 'description', 'phone', 'website', 'address', 'location', 'categories', 'place_id'] as const

// ----- homeowner -----
export const directorySearchSchema = z.object({
  houseId: id.optional(),
  pincode: pin.optional(),
  categoryId: id.optional(),
  q: z.string().trim().max(100).optional(),
  radiusKm: radius.default(50),
  ...page,
}).refine((v) => v.houseId || v.pincode, { message: 'Provide houseId or pincode' })

export const discoveryStatusSchema = z.object({ houseId: id, categoryId: id, radiusKm: radius.default(50) })

// ----- admin: lists -----
export const candidateListSchema = z.object({
  status: z.enum(['NEEDS_REVIEW', 'PUBLISHED', 'REJECTED', 'SUPPRESSED', 'LINKED']).optional(),
  sourceKey: z.string().max(60).optional(),
  categoryId: id.optional(),
  band: z.enum(['NONE', 'LOW', 'MEDIUM', 'HIGH']).optional(),
  pincode: pin.optional(),
  q: z.string().trim().max(100).optional(),
  ...page,
})

export const jobListSchema = z.object({
  status: z.enum(['QUEUED', 'RUNNING', 'PAUSED', 'SUCCEEDED', 'FAILED', 'DEAD', 'CANCELLED']).optional(),
  sourceKey: z.string().max(60).optional(),
  ...page,
})

export const coverageListSchema = z.object({
  pincode: pin.optional(),
  categoryId: id.optional(),
  status: z.enum(['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']).optional(),
  ...page,
})

// ----- admin: actions -----
export const discoveryRequestSchema = z.object({
  pincode: pin.optional(),
  houseId: id.optional(),
  radiusKm: radius.default(50),
  categoryIds: z.array(id).min(1).max(30),
  sourceKeys: z.array(z.string().max(60)).max(10).optional(),
}).refine((v) => v.pincode || v.houseId, { message: 'Provide pincode or houseId' })

export const jobActionSchema = z.object({ action: z.enum(['pause', 'resume', 'cancel', 'retry']), reason: reason.optional() })

const nullableText = (max: number) => z.string().trim().max(max).nullable()
export const candidateActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), reason: z.string().trim().max(500).optional(), confirmNotDuplicate: z.boolean().default(false) }),
  z.object({ action: z.literal('reject'), reason }),
  z.object({ action: z.literal('suppress'), reason }),
  z.object({ action: z.literal('merge'), businessId: id, reason }),
  z.object({
    action: z.literal('edit'), reason,
    changes: z.object({
      name: nullableText(200), description: nullableText(2000), phone: nullableText(40), website: nullableText(300),
      addressLine1: nullableText(200), locality: nullableText(120), city: nullableText(120), district: nullableText(120), state: nullableText(120),
      pincode: nullableText(10), latitude: z.number().min(-90).max(90).nullable(), longitude: z.number().min(-180).max(180).nullable(),
      categoryIds: z.array(id).max(15),
    }).partial().refine((c) => Object.keys(c).length > 0, { message: 'Provide at least one field to change' }),
  }),
  z.object({ action: z.literal('reevaluate') }),
])

export const sourceConfigSchema = z.object({
  enabled: z.boolean(),
  maxConcurrency: z.number().int().min(1).max(20),
  requestsPerMinute: z.number().int().min(1).max(10_000),
  dailyRequestQuota: z.number().int().min(0).max(1_000_000).nullable(),
  maxPagesPerJob: z.number().int().min(1).max(100),
  pageSize: z.number().int().min(1).max(100),
  refreshIntervalDays: z.number().int().min(1).max(365),
  maxAttempts: z.number().int().min(1).max(10),
  clearPause: z.literal(true),
}).partial().refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one setting' })

export const policyReviewSchema = z.object({
  status: z.enum(['APPROVED', 'BLOCKED', 'NEEDS_HUMAN_REVIEW']),
  notes: z.string().trim().min(10, 'Reviewer notes of at least 10 characters are required').max(2000),
  publicDisplayAllowed: z.boolean().optional(),
  permittedFields: z.array(z.enum(PERMITTED_FIELD_VOCAB)).max(12).optional(),
})

export const mappingCreateSchema = z.object({
  sourceKey: z.string().min(1).max(60),
  externalCode: z.string().trim().min(1).max(120),
  categoryId: id,
  label: z.string().trim().max(160).optional(),
})

export const unmappedQuerySchema = z.object({ sourceKey: z.string().min(1).max(60) })
export const tickBodySchema = z.object({ maxJobs: z.number().int().min(1).max(50).optional() }).default({})

export const housePincodeSchema = pin
export type CandidateAction = z.infer<typeof candidateActionSchema>
