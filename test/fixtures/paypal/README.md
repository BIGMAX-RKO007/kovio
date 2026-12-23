# PayPal B0 沙箱取证 fixtures

来源：PayPal Sandbox（Kovio Sandbox app，Business 账号 sb-7yty…938，C2），2026-12-23 实测采集。
全部为真实沙箱 API 响应 / 真实 webhook 事件（无 simulator mock；未观察项见文末）。

## 占位符约定

- 订单：`ORDER_ID_1`（baseline 100 USD）、`ORDER_ID_2`（items_usd 50）、`ORDER_ID_3`（shipping 105）、`ORDER_ID_4`（tax_exclusive 110）、`ORDER_ID_5`（items_jpy 1500）、`ORDER_ID_6`（inclusive 105）、`ORDER_ID_7`（jpy_simple 1000）、`ORDER_ID_8`…`ORDER_ID_14`（locale 矩阵 7 单）、`ORDER_ID_15`（create 幂等探针）、`ORDER_ID_16`（custom_id/invoice_id 探针）
- capture：`CAPTURE_ID_1`（ORDER_ID_1）、`CAPTURE_ID_2`（ORDER_ID_2）、`CAPTURE_ID_3`（ORDER_ID_3）、`CAPTURE_ID_4`（ORDER_ID_4）
- refund：`REFUND_ID_1`/`REFUND_ID_2`（ORDER_ID_1 的 10.00/90.00）、`REFUND_ID_3`/`REFUND_ID_4`（ORDER_ID_2 的 5.00/45.00）、`REFUND_ID_5`（ORDER_ID_3 的 105.00）、`REFUND_ID_6`/`REFUND_ID_7`（ORDER_ID_4 的 20.00/90.00）
- event：`EVENT_ID_1`…（按事件产生顺序）
- 其他：`PAYER_ID_1`、`MERCHANT_ID_1`、`WEBHOOK_ID_1`、`WEBHOOK_SITE_ID`；邮箱/姓名/地址均为占位符；金额、币种、状态、错误码/issue 保持原样。
- approve/payer-action URL 保留 host/path，token 值替换为订单占位符（如 `https://www.sandbox.paypal.com/checkoutnow?token=ORDER_ID_1`）。
- 未保存任何 Authorization/access token/client secret/webhook 签名头实际值；webhook 样例只保留事件 body。

## 文件清单与来源

| 文件 | 来源 | 说明 |
|---|---|---|
| order-create-*.json | API 响应（create order） | baseline / shipping+NO_SHIPPING / items(USD,JPY) / tax_exclusive / inclusive（无 tax_total）/ jpy_simple / custom_id+invoice_id 均 201 |
| order-create-locale-matrix.json | API 响应摘要 | 下划线 7 个全部 400 INVALID_PARAMETER_SYNTAX；连字符 7 个（en-US, ja-JP, de-DE, fr-FR, it-IT, es-ES, pt-BR）全部 201 |
| order-create-idempotent.json | API 响应 | 同 PayPal-Request-Id 重复 create：首次 201、重放 200 且同一订单 |
| order-get-created/approved/completed.json | API 响应（GET order） | CREATED → APPROVED → COMPLETED |
| capture-order-completed.json | API 响应（POST capture） | 201，订单 COMPLETED，capture COMPLETED |
| capture-completed.json | API 响应（GET capture） | capture 资源，含 supplementary_data.related_ids.order_id |
| capture-duplicate.json | API 响应 | 换新 key 重复 capture：422 UNPROCESSABLE_ENTITY / ORDER_ALREADY_CAPTURED |
| capture-duplicate-same-key.json | API 响应 | 同 key 重放：200，返回同一 capture id/COMPLETED |
| refund-*.json | API 响应（POST refund） | partial 10 / remaining 90 / full 105 均 201 COMPLETED |
| refund-after-partial-original-total.json | API 响应 | 已部分退款 5.00 后传原总额 50.00：201，实际退剩余 45.00（不拒绝） |
| refund-after-partial-omitted-amount.json | API 响应 | 已部分退款 20.00 后省略 amount：201，实际退剩余 90.00 |
| refund-fully-refunded-error.json | API 响应 | 已全额退款后再退款：422 CAPTURE_FULLY_REFUNDED |
| order-after-partial-refund.json / order-after-full-refund.json | API 响应（GET order） | purchase_units[].payments.refunds[] 列出每笔单次退款 |
| capture-after-partial-refund.json | API 响应（GET capture） | capture GET 不含 refunds 数组，状态 PARTIALLY_REFUNDED |
| verify-webhook-signature.json | API 响应（verify-webhook-signature） | 原样 SUCCESS；篡改 body/transmission_id/错误 webhook_id → FAILURE；非法格式 webhook_id → 400（pattern ^[a-zA-Z0-9]+$） |
| webhook-*.json | 真实 webhook 事件 body | ORDER.APPROVED / CAPTURE.COMPLETED（supplementary_data.related_ids.order_id 存在）/ CAPTURE.REFUNDED（resource 是 refund 对象，amount 为单次退款额，links.up 指向 capture） |

观察到的 webhook 头名称（值未保存）：accept, content-length, content-type, correlation-id, host, paypal-auth-algo, paypal-auth-version, paypal-cert-url, paypal-transmission-id, paypal-transmission-sig, paypal-transmission-time, user-agent。

## 未观察项（非阻塞）

PAYMENT.CAPTURE.PENDING / DENIED / DECLINED、payer-action 链接、CHECKOUT.PAYMENT-APPROVAL.REVERSED 实际投递——本环境未诱发，需在后续沙箱/生产受控验证中标注人工确认。注意：CHECKOUT.PAYMENT-APPROVAL.REVERSED 与两个 capture 拒绝事件名已通过 Webhooks API 注册成功（全部 8 个事件名均被受理）。
