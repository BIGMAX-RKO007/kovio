import { describe, it, expect } from 'vitest';
import {
  PayPalWebhookError,
  captureIdFromRefund,
  captureFromOrder,
  cumulativeRefundFromOrder,
  isCaptureFullyRefundedError,
  isOrderAlreadyCapturedError,
  isTransientPayPalStatus,
  orderIdFromResource,
  parsePayPalAmount,
  parsePayPalEvent,
  payPalMoneyToCents,
} from './webhook';
import approved from '../../../../test/fixtures/paypal/webhook-checkout-order-approved.json';
import captureCompleted from '../../../../test/fixtures/paypal/webhook-payment-capture-completed.json';
import refundedPartial from '../../../../test/fixtures/paypal/webhook-payment-capture-refunded-partial.json';
import orderAfterPartialRefund from '../../../../test/fixtures/paypal/order-after-partial-refund.json';
import captureDuplicate from '../../../../test/fixtures/paypal/capture-duplicate.json';
import refundFullyError from '../../../../test/fixtures/paypal/refund-fully-refunded-error.json';

describe('PayPal webhook pure helpers (B0 fixtures)', () => {
  it('parses decimal amount strings into integer minor units', () => {
    expect(parsePayPalAmount('100.00', 'USD')).toBe(10000);
    expect(parsePayPalAmount('10', 'JPY')).toBe(10);
    expect(parsePayPalAmount('1.234', 'BHD')).toBe(1234);
    expect(parsePayPalAmount('0.05', 'USD')).toBe(5);
    expect(() => parsePayPalAmount('1.234', 'USD')).toThrow(PayPalWebhookError);
    expect(() => parsePayPalAmount('abc', 'USD')).toThrow(PayPalWebhookError);
  });

  it('reads B0 event resources accurately', () => {
    const approvedEvent = parsePayPalEvent(JSON.stringify(approved));
    expect(approvedEvent.event_type).toBe('CHECKOUT.ORDER.APPROVED');
    expect(approvedEvent.resource.id).toBe('ORDER_ID_1');
    expect(approvedEvent.resource.payer.email_address).toBe('buyer@example.invalid');

    const completedEvent = parsePayPalEvent(JSON.stringify(captureCompleted));
    expect(orderIdFromResource(completedEvent.resource)).toBe('ORDER_ID_1');
    expect(payPalMoneyToCents(completedEvent.resource.amount)).toEqual({ cents: 10000, currency: 'USD' });

    const refundEvent = parsePayPalEvent(JSON.stringify(refundedPartial));
    expect(captureIdFromRefund(refundEvent.resource)).toBe('CAPTURE_ID_1');
    // B0 key pitfall: total_refunded_amount is the ABSOLUTE cumulative value,
    // while resource.amount is only this single refund's delta.
    expect(payPalMoneyToCents(refundEvent.resource.amount)).toEqual({ cents: 1000, currency: 'USD' });
    expect(payPalMoneyToCents(refundEvent.resource.seller_payable_breakdown.total_refunded_amount))
      .toEqual({ cents: 10000, currency: 'USD' });

    const order = JSON.parse(JSON.stringify(orderAfterPartialRefund));
    const cap = captureFromOrder(order);
    expect(cap?.id).toBe('CAPTURE_ID_1');
    expect(cumulativeRefundFromOrder(order)?.cents).toBeGreaterThan(0);
  });

  it('classifies status/error shapes from B0 fixtures', () => {
    expect(isTransientPayPalStatus(429)).toBe(true);
    expect(isTransientPayPalStatus(502)).toBe(true);
    expect(isTransientPayPalStatus(404)).toBe(false);
    expect(isOrderAlreadyCapturedError(422, captureDuplicate)).toBe(true);
    expect(isOrderAlreadyCapturedError(400, captureDuplicate)).toBe(false);
    expect(isCaptureFullyRefundedError(422, refundFullyError)).toBe(true);
    expect(() => parsePayPalEvent('not json')).toThrow(PayPalWebhookError);
  });
});
