import { getConfig } from '../../config';
import type { Order } from '../orders/db';
import { orderReference } from '../orders/number';
import type { EmailMessage } from './provider';
import { PALETTE, emailShell, emailLabel, emailButton, escapeHtml } from './layout';

/** One downloadable item, addressed by a tokenized capability URL. */
export interface DownloadLink {
  name: string;
  url: string;
}

/**
 * Build the digital-delivery notice. The ONLY thing this email carries is a
 * set of tokenized download URLs — never the file itself, its storage key, or
 * an attachment. Each URL is scoped to this order's current guest-access token,
 * so rotating that token invalidates the links here just like every other guest
 * link (see the reissue notice).
 *
 * `order.email` must be set; the caller checks that and the refund/token
 * preconditions before building.
 */
export function digitalDeliveryEmail(
  order: Order,
  storeName: string,
  links: DownloadLink[],
): EmailMessage {
  const num = orderReference(order.public_id, order.id, getConfig().orderNumber);

  const text = [
    `Your digital downloads from ${storeName} are ready.`,
    ``,
    `Order #${num}:`,
    ...links.flatMap((link) => [`- ${link.name}`, `  ${link.url}`, ``]),
    `These links are private to you. Please don't share them.`,
  ].join('\n');

  const html = emailShell({
    storeName,
    heading: 'Your downloads are ready',
    subheading: `Order #${escapeHtml(num)}`,
    body:
      emailLabel('Downloads') +
      links
        .map(
          (link) =>
            `<p style="margin:0 0 4px;font-size:14px;line-height:1.6;">${escapeHtml(link.name)}</p>` +
            emailButton(link.url, `Download ${link.name}`),
        )
        .join('') +
      `<p style="margin:0;font-size:12px;line-height:1.6;color:${PALETTE.muted};">These links are private to you. Please don't share them.</p>`,
    footer: `Questions about your order? Just reply to this email.`,
  });

  return {
    to: order.email!,
    subject: `Your downloads for order #${num} are ready`,
    html,
    text,
  };
}
