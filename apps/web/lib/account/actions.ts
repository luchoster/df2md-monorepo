'use server'

import { refresh } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import type Stripe from 'stripe'
import { z } from 'zod'
import { clampSchedule, describeSchedule } from '@/lib/pricing'
import { siteOrigin } from '@/lib/site-url'
import { hasPauseCoupon, stripe } from '@/lib/stripe'
import { createClient } from '@/lib/supabase/server'
import type { FormState } from './auth-actions'
import { getProfile, getUser } from './session'
import { getStripeCustomerId } from './stripe-customer'

const str = (form: FormData, key: string) => String(form.get(key) ?? '').trim()
const optional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
const fieldErrors = (error: z.ZodError) =>
  Object.fromEntries(error.issues.map((i) => [String(i.path[0]), i.message]))

const SIGNED_OUT: FormState = { error: 'Your session has expired. Please sign in again.' }

// ---------------------------------------------------------------- profile

const profileSchema = z.object({
  first_name: z.string().trim().min(1, 'Enter your first name').max(80),
  last_name: z.string().trim().min(1, 'Enter your last name').max(80),
  phone: optional(30),
  address_line1: optional(200),
  address_line2: optional(200),
  city: optional(100),
  state: z.string().trim().length(2).default('NV'),
  postal_code: z
    .string()
    .trim()
    .regex(/^(\d{5}(-\d{4})?)?$/, 'Enter a 5-digit ZIP code')
    .transform((v) => v || null),
  delivery_notes: optional(500)
})

export async function updateProfile(_: FormState, form: FormData): Promise<FormState> {
  const user = await getUser()
  if (!user) return SIGNED_OUT
  const parsed = profileSchema.safeParse(
    Object.fromEntries(Object.keys(profileSchema.shape).map((k) => [k, str(form, k)]))
  )
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) }

  const supabase = await createClient()
  const { error } = await supabase.from('profiles').update(parsed.data).eq('id', user.id)
  if (error) return { error: 'We could not save your details. Please try again.' }

  // Keep the Stripe customer's name and phone in step (receipts, card-holder name)
  const customerId = await getStripeCustomerId(user, await getProfile())
  if (stripe && customerId)
    await stripe.customers
      .update(customerId, {
        name: `${parsed.data.first_name} ${parsed.data.last_name}`,
        phone: parsed.data.phone ?? undefined
      })
      .catch(() => {})
  refresh()
  return { done: true }
}

// ---------------------------------------------------------------- dogs

const petSchema = z.object({
  name: z.string().trim().min(1, 'Enter your dog’s name').max(80),
  breed: optional(80),
  birth_date: z
    .string()
    .trim()
    .regex(/^(\d{4}-\d{2}-\d{2})?$/, 'Pick a date')
    .transform((v) => v || null)
})

export async function addPet(_: FormState, form: FormData): Promise<FormState> {
  const user = await getUser()
  if (!user) return SIGNED_OUT
  const parsed = petSchema.safeParse({
    name: str(form, 'name'),
    breed: str(form, 'breed'),
    birth_date: str(form, 'birth_date')
  })
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) }
  const supabase = await createClient()
  const { error } = await supabase.from('pets').insert({ ...parsed.data, user_id: user.id })
  if (error) return { error: 'We could not add your dog. Please try again.' }
  refresh()
  return { done: true }
}

export async function removePet(form: FormData) {
  const user = await getUser()
  if (!user) return
  const supabase = await createClient()
  // row-level security limits this to the customer's own dogs
  await supabase.from('pets').delete().eq('id', str(form, 'id')).eq('user_id', user.id)
  refresh()
}

// ---------------------------------------------------------------- payment methods

/** Opens Stripe's customer portal (saved cards, invoices) and comes back to the account. */
export async function openBillingPortal() {
  const user = await getUser()
  if (!user) redirect('/login?next=/account')
  const customerId = await getStripeCustomerId(user, await getProfile(), { create: true })
  if (!stripe || !customerId) redirect('/account?error=payments')
  const h = await headers()
  const origin = siteOrigin(
    `${h.get('x-forwarded-proto') ?? 'https'}://${h.get('x-forwarded-host') ?? h.get('host')}`
  )
  const portal = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${origin}/account`
  })
  redirect(portal.url)
}

// ---------------------------------------------------------------- Autoship

/** Loads a subscription only if it belongs to the signed-in customer. */
async function ownSubscription(id: string) {
  const user = await getUser()
  if (!user || !stripe) return null
  const customerId = await getStripeCustomerId(user, await getProfile())
  if (!customerId || !id.startsWith('sub_')) return null
  const sub = await stripe.subscriptions
    .retrieve(id, { expand: ['discounts.source.coupon'] })
    .catch(() => null)
  if (!sub || sub.status === 'canceled') return null
  const owner = typeof sub.customer === 'string' ? sub.customer : sub.customer.id
  return owner === customerId ? { sub, stripe } : null
}

const NOT_FOUND: FormState = { error: 'We couldn’t find that Autoship. Please refresh the page.' }
const PAUSED = 'This Autoship is paused. Resume it first, then change the schedule.'

type AutoshipAction = 'update' | 'pause' | 'resume' | 'cancel'

const FAILED: Record<AutoshipAction, string> = {
  update: 'We couldn’t save your changes. Please try again or give us a call.',
  pause: 'We couldn’t pause your Autoship. Please try again or give us a call.',
  resume: 'We couldn’t resume your Autoship. Please try again or give us a call.',
  cancel: 'We couldn’t cancel your Autoship. Please try again or give us a call.'
}

const CARD_CODES = new Set([
  'card_declined',
  'expired_card',
  'insufficient_funds',
  'incorrect_cvc',
  'incorrect_number',
  'authentication_required',
  'payment_method_unactivated',
  'missing'
])
const TEMPORARY_TYPES = new Set(['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'])

/** The fields of a Stripe error we read; anything else thrown comes back empty. */
function stripeErrorInfo(error: unknown) {
  const e = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>
  return {
    type: typeof e.type === 'string' ? e.type : '',
    code: typeof e.code === 'string' ? e.code : '',
    message: typeof e.message === 'string' ? e.message : '',
    statusCode: typeof e.statusCode === 'number' ? e.statusCode : 0,
    requestId: typeof e.requestId === 'string' ? e.requestId : null
  }
}

/** Logs a failed Autoship change with Stripe's request id, for looking it up in the dashboard. */
function logAutoshipError(error: unknown, action: AutoshipAction) {
  const { requestId } = stripeErrorInfo(error)
  console.error(`autoship ${action} failed`, { requestId }, error)
}

/** Turns a Stripe failure into a plain message for the customer; Stripe's own text never shows. */
function autoshipErrorMessage(error: unknown, action: AutoshipAction): string {
  const { type, code, message, statusCode } = stripeErrorInfo(error)
  if (/paused/i.test(message)) return PAUSED
  if (
    type === 'StripeCardError' ||
    CARD_CODES.has(code) ||
    /payment (method|source)/i.test(message)
  )
    return 'Your card couldn’t be charged. Please update your card under Payment methods, then try again.'
  if (code === 'resource_missing') return NOT_FOUND.error ?? FAILED[action]
  if (TEMPORARY_TYPES.has(type) || statusCode >= 500 || code === 'rate_limit')
    return 'Payments are temporarily unavailable. Please try again in a few minutes.'
  return FAILED[action]
}

export async function pauseAutoship(_: FormState, form: FormData): Promise<FormState> {
  const found = await ownSubscription(str(form, 'id'))
  if (!found) return NOT_FOUND
  try {
    await found.stripe.subscriptions.update(found.sub.id, {
      pause_collection: { behavior: 'void' }
    })
  } catch (error) {
    logAutoshipError(error, 'pause')
    return { error: autoshipErrorMessage(error, 'pause') }
  }
  refresh()
  return { done: true }
}

export async function resumeAutoship(_: FormState, form: FormData): Promise<FormState> {
  const found = await ownSubscription(str(form, 'id'))
  if (!found) return NOT_FOUND
  try {
    await found.stripe.subscriptions.update(found.sub.id, {
      pause_collection: '',
      // Paused on the old shop: its 100%-off coupon is the pause
      ...(hasPauseCoupon(found.sub) ? { discounts: '' } : {})
    })
  } catch (error) {
    logAutoshipError(error, 'resume')
    return { error: autoshipErrorMessage(error, 'resume') }
  }
  refresh()
  return { done: true }
}

export async function cancelAutoship(_: FormState, form: FormData): Promise<FormState> {
  const found = await ownSubscription(str(form, 'id'))
  if (!found) return NOT_FOUND
  try {
    await found.stripe.subscriptions.cancel(found.sub.id)
  } catch (error) {
    logAutoshipError(error, 'cancel')
    return { error: autoshipErrorMessage(error, 'cancel') }
  }
  refresh()
  return { done: true }
}

const editSchema = z.object({
  count: z.coerce.number().int().min(1, 'At least 1').max(365),
  interval: z.enum(['day', 'week', 'month']),
  nextDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date')
})

const MAX_DAYS_AHEAD = 365

/**
 * Changes how often an Autoship comes, its quantities and the next order date. The next date is
 * set as the subscription's trial end, so changing the frequency never charges right away (Stripe
 * would otherwise start a new billing period immediately); the new schedule starts from there.
 */
export async function updateAutoship(_: FormState, form: FormData): Promise<FormState> {
  const found = await ownSubscription(str(form, 'id'))
  if (!found) return NOT_FOUND
  const parsed = editSchema.safeParse({
    count: form.get('count'),
    interval: form.get('interval'),
    nextDate: form.get('nextDate')
  })
  if (!parsed.success) return { fieldErrors: fieldErrors(parsed.error) }

  const { sub, stripe: s } = found
  // Setting trial_end makes Stripe create an invoice, which it refuses while paused
  if (sub.pause_collection || hasPauseCoupon(sub) || sub.status === 'paused')
    return { error: PAUSED }
  const schedule = clampSchedule({ interval: parsed.data.interval, count: parsed.data.count })
  // Orders go out around 9am Las Vegas time (16:00 UTC) on the chosen day
  const next = Math.floor(Date.parse(`${parsed.data.nextDate}T16:00:00Z`) / 1000)
  const now = Math.floor(Date.now() / 1000)
  if (next <= now + 3600) return { fieldErrors: { nextDate: 'Pick a date after today' } }
  if (next > now + MAX_DAYS_AHEAD * 86400)
    return { fieldErrors: { nextDate: 'Pick a date within the next year' } }

  const items: Stripe.SubscriptionUpdateParams.Item[] = []
  for (const item of sub.items.data) {
    const raw = form.get(`qty_${item.id}`)
    const quantity = raw === null ? (item.quantity ?? 1) : Number(raw)
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 99)
      return { fieldErrors: { [`qty_${item.id}`]: 'Enter 0–99' } }
    if (quantity === 0) {
      items.push({ id: item.id, deleted: true })
      continue
    }
    const product =
      typeof item.price.product === 'string' ? item.price.product : item.price.product.id
    items.push({
      id: item.id,
      quantity,
      price_data: {
        currency: item.price.currency,
        product,
        unit_amount: item.price.unit_amount ?? 0,
        recurring: { interval: schedule.interval, interval_count: schedule.count }
      },
      tax_rates: item.tax_rates?.map((t) => t.id) ?? []
    })
  }
  if (!items.some((i) => !i.deleted))
    return { error: 'To stop every item, cancel the Autoship instead.' }

  try {
    await s.subscriptions.update(sub.id, {
      items,
      trial_end: next,
      proration_behavior: 'none',
      metadata: { autoship_schedule: describeSchedule(schedule) }
    })
  } catch (error) {
    logAutoshipError(error, 'update')
    return { error: autoshipErrorMessage(error, 'update') }
  }
  refresh()
  return { done: true }
}
