import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import axios from 'axios'

import '../mocks/process.env.js'

import { Card } from '@shared/data/api/Card.js'
import { ErrorCode } from '@shared/data/Errors.js'
import { LNBITS_INVOICE_READ_KEY, LNBITS_ORIGIN } from '@backend/constants.js'
import { updateCard } from '@backend/database/deprecated/queries.js'
import { checkIfCardIsUsed, getLnurlwCreationTimestamp } from '@backend/services/lnbitsHelpers.js'

vi.mock('axios', () => ({ default: { get: vi.fn() } }))
vi.mock('@backend/database/client', () => ({ asTransaction: vi.fn() }))
vi.mock('@backend/database/deprecated/queries', () => ({
  createCard: vi.fn(),
  updateCard: vi.fn(),
}))

const withdrawLinkCreatedAt = '2026-10-26T08:00:00.000Z'
const paymentTime = '2026-10-26T08:00:30.000Z'

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('checkIfCardIsUsed', () => {
  it('skips LNbits when the card has no withdraw link', async () => {
    const card = Card.parse({ cardHash: 'unfunded-card' })

    await checkIfCardIsUsed(card)

    expect(axios.get).not.toHaveBeenCalled()
    expect(updateCard).not.toHaveBeenCalled()
  })

  it('preserves an already recorded withdrawal', async () => {
    const card = createCard()
    card.used = 1_700_000_000

    await checkIfCardIsUsed(card)

    expect(card.used).toBe(1_700_000_000)
    expect(axios.get).not.toHaveBeenCalled()
    expect(updateCard).not.toHaveBeenCalled()
  })

  it('does not query payments when the withdraw link is unused', async () => {
    const card = createCard()
    mockWithdrawLink(0)

    await checkIfCardIsUsed(card)

    expect(axios.get).toHaveBeenCalledExactlyOnceWith(
      `${LNBITS_ORIGIN}/withdraw/api/v1/links/${card.lnbitsWithdrawId}`,
      expect.any(Object),
    )
    expect(card.used).toBeNull()
    expect(card.withdrawPending).toBe(false)
    expect(updateCard).not.toHaveBeenCalled()
  })

  it('records a withdrawal only for a successful payment linked to the lnurlw', async () => {
    const card = createCard()
    card.withdrawPending = true
    mockWithdrawLink(1)
    mockPayments([{
      status: 'success',
      extra: { tag: 'withdraw', withdrawal_link_id: card.lnbitsWithdrawId },
    }])

    await checkIfCardIsUsed(card)

    expect(card.used).toEqual(expect.any(Number))
    expect(card.withdrawPending).toBe(false)
    expect(console.error).not.toHaveBeenCalled()
    expect(updateCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      lnbitsWithdrawId: card.lnbitsWithdrawId,
      used: card.used,
    }))
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(axios.get).toHaveBeenLastCalledWith(`${LNBITS_ORIGIN}/api/v1/payments`, {
      headers: {
        'Content-type': 'application/json',
        'X-Api-Key': LNBITS_INVOICE_READ_KEY,
      },
      params: {
        'status[eq]': 'success',
        limit: 100,
        offset: 0,
        sortby: 'time',
        direction: 'desc',
      },
    })
  })

  it.each([
    ['no payments', []],
    ['a failed payment with a delivered webhook', [{
      status: 'failed',
      pending: false,
      extra: {
        tag: 'withdraw',
        withdrawal_link_id: 'withdraw-link',
        wh_success: true,
        wh_response: JSON.stringify({ status: 'success', data: { cardHash: 'funded-card' } }),
      },
    }]],
    ['a pending payment', [{
      status: 'pending',
      extra: { tag: 'withdraw', withdrawal_link_id: 'withdraw-link' },
    }]],
    ['a successful payment for another link', [{
      status: 'success',
      extra: { tag: 'withdraw', withdrawal_link_id: 'another-link' },
    }]],
    ['a successful payment from another extension', [{
      status: 'success',
      extra: { tag: 'lnurlp', withdrawal_link_id: 'withdraw-link' },
    }]],
    ['a successful payment without a link id', [{
      status: 'success',
      extra: { tag: 'withdraw' },
    }]],
    ['successful payments without metadata', [
      { status: 'success' },
      { status: 'success', extra: null },
      { status: 'success', extra: {} },
    ]],
  ])('keeps the consumed link pending with %s, without recreating it', async (_, payments) => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments(payments)

    await checkIfCardIsUsed(card)

    expect(card.used).toBeNull()
    expect(card.withdrawPending).toBe(true)
    expect(card.lnbitsWithdrawId).toBe('withdraw-link')
    expect(updateCard).not.toHaveBeenCalled()
    expect(axios.get).toHaveBeenCalledTimes(2)
  })

  it('finds a successful payment on a later page', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments(createUnrelatedPayments(100))
    mockPayments([createSuccessfulPayment('matching-payment')])

    await checkIfCardIsUsed(card)

    expect(card.used).toEqual(expect.any(Number))
    expect(updateCard).toHaveBeenCalledOnce()
    expect(axios.get).toHaveBeenCalledTimes(3)
    expect(axios.get).toHaveBeenLastCalledWith(`${LNBITS_ORIGIN}/api/v1/payments`, expect.objectContaining({
      params: expect.objectContaining({ offset: 100, limit: 100, sortby: 'time', direction: 'desc' }),
    }))
  })

  it.each([0, 20])('stops on a final page of %i unrelated payments', async (lastPageSize) => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments(createUnrelatedPayments(100))
    mockPayments(createUnrelatedPayments(lastPageSize))

    await checkIfCardIsUsed(card)

    expect(card.used).toBeNull()
    expect(card.withdrawPending).toBe(true)
    expect(updateCard).not.toHaveBeenCalled()
    expect(axios.get).toHaveBeenCalledTimes(3)
  })

  it('stops at a payment older than the link, even on a full page', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([
      ...createUnrelatedPayments(99),
      { ...createSuccessfulPayment('too-old'), time: '2026-10-26T07:59:59.999Z' },
    ])

    await checkIfCardIsUsed(card)

    expect(card.used).toBeNull()
    expect(card.withdrawPending).toBe(true)
    expect(updateCard).not.toHaveBeenCalled()
    expect(axios.get).toHaveBeenCalledTimes(2)
  })

  it.each([
    withdrawLinkCreatedAt,
    '2026-10-26T10:00:00.000+02:00',
    Date.parse(withdrawLinkCreatedAt) / 1000,
  ])('includes payments exactly at link creation with timestamp %s', async (time) => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([{ ...createSuccessfulPayment('matching-payment'), time }])

    await checkIfCardIsUsed(card)

    expect(card.used).toEqual(expect.any(Number))
    expect(updateCard).toHaveBeenCalledOnce()
  })

  it('uses created_at instead of open_time, which changes when the link is used', async () => {
    mockWithdrawLink(1)

    expect(await getLnurlwCreationTimestamp('withdraw-link')).toBe(Date.parse(withdrawLinkCreatedAt) / 1000)
  })

  it('logs multiple successful payments on the same page and still records the withdrawal', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([
      createSuccessfulPayment('first-payment'),
      createSuccessfulPayment('second-payment'),
    ])

    await checkIfCardIsUsed(card)

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      'More than one successful payment found for withdraw link withdraw-link.',
    )
    expect(card.used).toEqual(expect.any(Number))
    expect(updateCard).toHaveBeenCalledOnce()
  })

  it('continues after the first match to find duplicate withdrawals on later pages', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([createSuccessfulPayment('first-payment'), ...createUnrelatedPayments(99)])
    mockPayments([createSuccessfulPayment('second-payment')])

    await checkIfCardIsUsed(card)

    expect(console.error).toHaveBeenCalledExactlyOnceWith(
      'More than one successful payment found for withdraw link withdraw-link.',
    )
    expect(card.used).toEqual(expect.any(Number))
    expect(updateCard).toHaveBeenCalledOnce()
    expect(axios.get).toHaveBeenCalledTimes(3)
  })

  it('does not report a duplicate withdrawal when pages contain the same payment', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([createSuccessfulPayment('same-payment'), ...createUnrelatedPayments(99)])
    mockPayments([createSuccessfulPayment('same-payment')])

    await checkIfCardIsUsed(card)

    expect(console.error).not.toHaveBeenCalled()
    expect(card.used).toEqual(expect.any(Number))
    expect(updateCard).toHaveBeenCalledOnce()
    expect(axios.get).toHaveBeenCalledTimes(3)
  })

  it('leaves the withdrawal unset if a later page fails after finding a match', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([createSuccessfulPayment('matching-payment'), ...createUnrelatedPayments(99)])
    vi.mocked(axios.get).mockRejectedValueOnce(new Error('LNbits unavailable'))

    await expect(checkIfCardIsUsed(card)).rejects.toMatchObject({
      code: ErrorCode.UnableToGetLnbitsPaymentRequests,
    })

    expect(card.used).toBeNull()
    expect(updateCard).not.toHaveBeenCalled()
  })

  it('leaves the withdrawal unset when the payment query fails', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    vi.mocked(axios.get).mockRejectedValueOnce(new Error('LNbits unavailable'))

    await expect(checkIfCardIsUsed(card)).rejects.toMatchObject({
      code: ErrorCode.UnableToGetLnbitsPaymentRequests,
    })

    expect(card.used).toBeNull()
    expect(updateCard).not.toHaveBeenCalled()
    expect(axios.get).toHaveBeenCalledTimes(2)
  })

  it('leaves the withdrawal unset when the payment response is malformed', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    vi.mocked(axios.get).mockResolvedValueOnce({ data: { detail: 'Invalid response' } })

    await expect(checkIfCardIsUsed(card)).rejects.toMatchObject({
      code: ErrorCode.UnableToGetLnbitsPaymentRequests,
    })

    expect(card.used).toBeNull()
    expect(updateCard).not.toHaveBeenCalled()
  })

  it('rejects invalid payment timestamps instead of silently stopping pagination', async () => {
    const card = createCard()
    mockWithdrawLink(1)
    mockPayments([{ ...createSuccessfulPayment('matching-payment'), time: 'invalid' }])

    await expect(checkIfCardIsUsed(card)).rejects.toMatchObject({
      code: ErrorCode.UnableToGetLnbitsPaymentRequests,
    })

    expect(card.used).toBeNull()
    expect(updateCard).not.toHaveBeenCalled()
  })
})

const createCard = () => Card.parse({
  cardHash: 'funded-card',
  lnbitsWithdrawId: 'withdraw-link',
})

const mockWithdrawLink = (used: number) => {
  vi.mocked(axios.get).mockResolvedValueOnce({ data: {
    id: 'withdraw-link',
    created_at: withdrawLinkCreatedAt,
    open_time: Date.parse('2026-10-26T08:01:00.000Z') / 1000,
    uses: 1,
    used,
  } })
}

const mockPayments = (payments: object[]) => {
  vi.mocked(axios.get).mockResolvedValueOnce({ data: payments.map((payment, index) => ({
    payment_hash: `payment-${index}`,
    time: paymentTime,
    ...payment,
  })) })
}

const createSuccessfulPayment = (paymentHash: string, withdrawLinkId = 'withdraw-link') => ({
  payment_hash: paymentHash,
  status: 'success',
  extra: { tag: 'withdraw', withdrawal_link_id: withdrawLinkId },
})

const createUnrelatedPayments = (count: number) => Array.from({ length: count }, (_, index) => (
  createSuccessfulPayment(`unrelated-payment-${index}`, `unrelated-link-${index}`)
))
