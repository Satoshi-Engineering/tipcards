import { randomBytes } from 'node:crypto'
import { test, expect } from '@playwright/test'
import bolt11 from 'bolt11'

import LNURLw from '@shared/modules/LNURL/LNURLw'
import { LNURLWithdrawRequest } from '@shared/modules/LNURL/models/LNURLWithdrawRequest'

import { fundCard, generateTestingCardHash, getCardStatus } from '@e2e/utils/card'
import { getCardVersion } from '@e2e/utils/database/cardVersion'
import sqlClient from '@e2e/utils/database/sqlClient'
import { lnbitsApplicationWalletApiContext, lnbitsTestUserWalletApiContext } from '@e2e/utils/lnbits/api/apiContext'

/*
 * Reproduce an unpaid withdrawal with a consumed link and a real LNbits webhook.
 * This setup relies on LNbits 1.6.0 with FakeWallet and withdraw 1.2.2 behavior:
 *
 * 1. Fund a card and generate a signed external invoice for its withdrawable amount.
 *    FakeWallet rejects this invoice because it was not created by FakeWallet.
 * 2. Attempt payment through the application wallet's payments API. LNbits stores
 *    a failed payment while leaving the withdrawal link's single-use token intact.
 *    Starting with the withdrawal callback instead would remove that token before
 *    payment fails, leaving used at 0, sending no webhook and preventing the retry.
 * 3. Wait until the link can be used, then submit the same invoice to its callback.
 *    The same payment hash makes LNbits find the existing failed payment. During
 *    _verify_external_payment(), FakeWallet reports pending on the status lookup,
 *    so LNbits returns the failed payment unchanged without throwing or paying again.
 * 4. The withdraw extension treats that return as success without checking payment
 *    status: it increments used and dispatches the webhook. Verify that the payment
 *    is still failed and unpaid, used is 1, and Tip Cards received the actual webhook.
 * 5. Assert that Tip Cards leaves withdrawn unset and the card withdrawPending.
 *    A consumed link and delivered webhook must not be mistaken for a paid invoice.
 *
 * The payment record and webhook are produced by LNbits through normal API calls.
 * Revalidate this reproduction when upgrading LNbits or the withdraw extension.
 */
test('failed payment keeps the card pending after LNbits consumes the withdraw link and sends its webhook', { tag: '@parallel-safe' }, async ({ request }) => {
  const cardHash = generateTestingCardHash()
  await fundCard(cardHash, lnbitsTestUserWalletApiContext)
  const { lnurlW: withdrawLinkId } = await getCardVersion(cardHash)
  expect(await getWithdrawnTimestamp(withdrawLinkId)).toBeNull()

  const lnurlResponse = await request.get(`${process.env.BACKEND_API_ORIGIN}/api/lnurl/${cardHash}`)
  await expect(lnurlResponse).toBeOK()
  const withdrawRequest = LNURLWithdrawRequest.parse(await lnurlResponse.json())
  const { paymentRequest, paymentHash } = createExternalInvoice(withdrawRequest.maxWithdrawable)

  await test.step('record a real failed payment in the application wallet', async () => {
    // FakeWallet rejects invoices it did not create. Paying it before the LNURL
    // callback leaves the card's single-use withdrawal available for the retry.
    const response = await lnbitsApplicationWalletApiContext.post('/api/v1/payments', {
      data: { out: true, bolt11: paymentRequest },
    })
    expect(response.ok()).toBe(false)
    expect(await response.json()).toMatchObject({
      status: 'failed',
      detail: 'Payment failed: Only internal invoices can be used!',
    })
  })

  await test.step('retry the failed invoice through the real withdrawal callback', async () => {
    const linkResponse = await lnbitsApplicationWalletApiContext.get(`/withdraw/api/v1/links/${withdrawLinkId}`)
    await expect(linkResponse).toBeOK()
    const link = await linkResponse.json()
    expect(link.used).toBe(0)
    await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(link.open_time + link.wait_time)

    // FakeWallet reports pending on the retry's status lookup. LNbits 1.6.0
    // returns the existing failed payment, and withdraw 1.2.2 consumes the link
    // and dispatches its webhook without checking that payment's status.
    const callbackResponse = await request.get(LNURLw.createCallbackUrl(withdrawRequest, paymentRequest))
    await expect(callbackResponse).toBeOK()
    expect(await callbackResponse.json()).toEqual({ status: 'OK' })
  })

  await test.step('verify the failed payment, consumed link and delivered webhook', async () => {
    const linkResponse = await lnbitsApplicationWalletApiContext.get(`/withdraw/api/v1/links/${withdrawLinkId}`)
    await expect(linkResponse).toBeOK()
    expect(await linkResponse.json()).toMatchObject({ used: 1 })

    const paymentResponse = await lnbitsApplicationWalletApiContext.get(`/api/v1/payments/${paymentHash}`)
    await expect(paymentResponse).toBeOK()
    const payment = await paymentResponse.json()
    expect(payment).toMatchObject({
      paid: false,
      status: 'failed',
      details: {
        payment_hash: paymentHash,
        amount: -withdrawRequest.maxWithdrawable,
        status: 'failed',
        preimage: null,
        extra: { wh_success: true },
      },
    })
    expect(JSON.parse(payment.details.extra.wh_response)).toMatchObject({
      status: 'success',
      data: { cardHash },
    })
  })

  expect.soft(await getWithdrawnTimestamp(withdrawLinkId)).toBeNull()
  expect.soft(await getCardStatus(cardHash)).toBe('withdrawPending')

  await test.step('keep the withdrawal pending when checking card usage again', async () => {
    const response = await request.get(`${process.env.BACKEND_API_ORIGIN}/api/card/${cardHash}`)
    await expect(response).toBeOK()
    expect(await response.json()).toMatchObject({
      status: 'success',
      data: { used: null, withdrawPending: true, lnbitsWithdrawId: withdrawLinkId },
    })
    expect(await getWithdrawnTimestamp(withdrawLinkId)).toBeNull()
  })
})

const getWithdrawnTimestamp = async (withdrawLinkId: string): Promise<Date | null> => {
  const sql = sqlClient()
  const rows = await sql<{ withdrawn: Date | null }[]>`
    SELECT withdrawn FROM public."LnurlW" WHERE "lnbitsId" = ${withdrawLinkId}
  `
  expect(rows).toHaveLength(1)
  return rows[0].withdrawn
}

const createExternalInvoice = (amountMsat: number) => {
  const paymentHash = randomBytes(32).toString('hex')
  const invoice = bolt11.encode({
    millisatoshis: String(amountMsat),
    tags: [
      { tagName: 'payment_hash', data: paymentHash },
      { tagName: 'payment_secret', data: randomBytes(32).toString('hex') },
      { tagName: 'description', data: 'Failed withdrawal regression test' },
    ],
  })
  const { paymentRequest } = bolt11.sign(invoice, randomBytes(32))
  if (!paymentRequest) {
    throw new Error('Failed to sign the external invoice')
  }
  return { paymentRequest, paymentHash }
}
