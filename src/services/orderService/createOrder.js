// ============================================================================
// ORDER SERVICE - Main order creation and processing
// ============================================================================
// This service handles:
// - Order creation and updates
// - Coupon validation and usage tracking
// - Inventory management (stock reduction)
// - Email notifications (customer, admin; CC/BCC on customer mail from SMTP settings)
// ============================================================================

const Order = require("../../models/order");
const Product = require("../../models/product");
const Coupon = require("../../models/coupon");
const path = require('path');
const fs = require('fs');
const { sendMail, getOrderNotifyRecipientEmail, getOrderConfirmationCcAndBcc } = require('../../utils/mailer');
const {
    notifyPurchaseReceipt,
    isSellerInvoiceEnabled,
} = require('../email/transactionalEmailService');
const {
  getOrderConfirmationResolved,
  applyOrderConfirmationCopyToHtml,
  getOrderNumberPrefixForGeneration,
} = require('../email/orderEmailCopyService');
const { ORDER_CONFIRMATION_DEFAULTS } = require('../../config/orderEmailTemplateDefaults');
const {
  getEmailBranding,
  applyEmailBrandingToHtml,
  googleFontsLinkTag,
} = require('../../utils/emailBranding');
const {
  emailFieldPresent,
  escapeHtml,
  buildCartItemVariantDetailsHtml,
  buildAdminNewOrderCartItemHtml,
} = require('../../utils/orderStatusEmailDynamicHtml');
const {
  normalizeMarketingAttribution,
  buildCustomerKey,
  shouldApplyMarketingAttribution,
  logMarketingAttributionTrace,
  logMarketingAttributionMissing,
} = require('../../utils/marketingAttribution');
const { scheduleServerConversions } = require('../conversionTracking');
const { resolveCheckoutProductSubtotal } = require('../pricing/resolvePaymentIntentProductSubtotal');
const { applyServerPricesToCart } = require('../pricing/applyServerPricesToCart');
const { computeCheckoutTotal } = require('../pricing/computeCheckoutTotal');
const { verifyPaymentForOrder, extractPaymentIntentId } = require('../pricing/verifyPaymentForOrder');
const { buildPricingScope } = require('../pricing/buildPricingScope');
const {
  auditStarted,
  auditSuccess,
  auditFailure,
  auditBlocked,
  startTimer,
} = require('../audit/checkoutAudit');
const { buildMarketingUserDataHashes } = require('../../utils/hashPii');
const { getDeliveryPrice, addDelivery, formatDeliveryPrice } = require('../../utils/orderTotals');

// ============================================================================
// HELPER FUNCTIONS - Coupon Management
// ============================================================================

/**
 * Check if a user has already used a specific coupon
 * @param {string} userId - The user ID
 * @param {string} couponCode - The coupon code to check
 * @returns {Promise<boolean>} True if coupon was already used
 */
const hasUserUsedCoupon = async (userId, couponCode) => {
    try {
        console.log("userId", userId);
        console.log("couponCode", couponCode);

        const order = await Order.findOne({
            "contactDetails.userId": userId,
            "coupon.code": couponCode,
            "status": { $ne: "Failed" },
        });

       console.log("order found", order);

        return !!order;
    } catch (error) {
        console.error("Error checking coupon usage:", error);
        throw new Error("Internal server error while checking coupon usage.");
    }
};

/**
 * Update coupon usage count and history
 * @param {string} couponCode - The coupon code
 * @param {string} userId - The user ID
 * @param {string} orderId - The order ID
 * @returns {Promise<boolean>} True if successful
 */
const updateCouponUsage = async (couponCode, userId, orderId) => {
    try {
        if (!couponCode || !userId || !orderId) {
            console.log("Missing required parameters for updating coupon usage");
            return false;
        }

        const coupon = await Coupon.findOne({ code: couponCode });

        if (!coupon) {
            console.log(`Coupon with code ${couponCode} not found`);
            return false;
        }

        coupon.used = (coupon.used || 0) + 1;

        if (!coupon.usageHistory) {
            coupon.usageHistory = [];
        }

        coupon.usageHistory.push({
            userId: userId,
            orderId: orderId,
            usedAt: new Date()
        });

        await coupon.save();
        console.log(`Coupon ${couponCode} usage updated for user ${userId} and order ${orderId}`);
        return true;
    } catch (error) {
        console.error("Error updating coupon usage:", error);
        return false;
    }
};

// ============================================================================
// HELPER FUNCTIONS - Inventory Management
// ============================================================================

/**
 * Reduce product variant quantities when order is confirmed
 * Handles single products, single-variant products, and multi-variant products
 * Skips trade-in products as they don't have physical inventory
 *
 * @param {Array} cart - The cart items array
 * @returns {Promise<Array>} Array of update results
 */
const reduceVariantQuantities = async (cart) => {
    try {
        console.log("🔄 Starting to reduce variant quantities...");

        const updateResults = [];

        for (const item of cart) {
            try {
                const { productId, SKU, EIN, name, qty } = item;

                // Skip trade-in products - they don't have stock to reduce
                if (item.isTradeIn || productId === 'trade-in') {
                    console.log(`⏭️ Skipping trade-in product: ${item.name || item.productName}`);
                    continue;
                }

                // Validate required fields
                if (!productId) {
                    console.log(`⚠️ Skipping item - missing productId:`, item.productName || 'Unknown');
                    continue;
                }

                if (!qty || qty <= 0) {
                    console.log(`⚠️ Skipping item - invalid quantity:`, qty);
                    continue;
                }

                // Find the product by ID
                const product = await Product.findById(productId);

                if (!product) {
                    console.log(`❌ Product not found for ID: ${productId}`);
                    continue;
                }

                // Check if this is a single product (no variants) or a variant-based product
                const isSingleProduct = !product.variantValues || product.variantValues.length === 0;
                const isSingleVariantProduct = product.variantValues && product.variantValues.length === 1;

                let variant = null;
                let variantIndex = -1;
                let currentQuantity = 0;

                if (isSingleProduct) {
                    // Handle single product (no variants at all)
                    console.log(`📦 Processing single product: ${product.name}`);
                    currentQuantity = product.Quantity || 0;
                    // Create a pseudo-variant object for consistent processing
                    variant = {
                        _id: product._id,
                        name: product.name,
                        SKU: product.SKU,
                        Quantity: currentQuantity
                    };
                } else if (isSingleVariantProduct) {
                    // Handle products with only one variant (e.g., variant name = "single")
                    console.log(`📦 Processing single-variant product: ${product.name}`);
                    variantIndex = 0; // Only one variant, so use index 0
                    variant = product.variantValues[0];
                    currentQuantity = variant.Quantity || 0;
                } else {
                    // Handle variant-based product
                    const variantId = item.variantId || item._id;

                    // First try matching by variantId/_id (most accurate)
                    if (variantId) {
                        variantIndex = product.variantValues.findIndex(v =>
                            v._id && v._id.toString() === variantId.toString()
                        );
                    }

                    // Fallback to SKU matching
                    if (variantIndex === -1 && SKU) {
                        variantIndex = product.variantValues.findIndex(v => v.SKU === SKU);
                    }

                    // Fallback to EIN matching
                    if (variantIndex === -1 && EIN) {
                        variantIndex = product.variantValues.findIndex(v => v.EIN === EIN);
                    }

                    // Fallback to name matching
                    if (variantIndex === -1 && name) {
                        variantIndex = product.variantValues.findIndex(v => v.name === name);
                    }

                    if (variantIndex === -1) {
                        console.log(`❌ Variant not found in product ${product.name}`);
                        console.log(`   Looking for - VariantId: ${variantId}, SKU: ${SKU}, EIN: ${EIN}, Name: ${name}`);
                        continue;
                    }

                    // Get the variant
                    variant = product.variantValues[variantIndex];
                    currentQuantity = variant.Quantity || 0;
                }

                // Check if enough stock is available
                if (currentQuantity < qty) {
                    console.log(`⚠️ Warning: Insufficient stock for ${product.name} - ${variant.name}`);
                    console.log(`   Available: ${currentQuantity}, Ordered: ${qty}`);
                }

                // Calculate new quantity (ensure it doesn't go negative)
                const newQuantity = Math.max(0, currentQuantity - qty);

                console.log(`📦 Reducing quantity for: ${product.name}`);
                console.log(`   Variant: ${variant.name}`);
                console.log(`   Variant ID: ${variant._id}`);
                console.log(`   SKU: ${variant.SKU}`);
                console.log(`   Current Quantity: ${currentQuantity}`);
                console.log(`   Ordered Quantity: ${qty}`);
                console.log(`   New Quantity: ${newQuantity}`);

                // Update the quantity based on product type
                if (isSingleProduct) {
                    // Update single product quantity (no variants at all)
                    product.Quantity = newQuantity;

                    // Optional: Mark product as out of stock if quantity reaches 0
                    if (newQuantity === 0) {
                        product.status = false;
                        console.log(`   🔴 Product marked as OUT OF STOCK`);
                    }
                } else if (isSingleVariantProduct) {
                    // Update single-variant product (has 1 variant in array)
                    product.variantValues[0].Quantity = newQuantity;

                    // Optional: Mark variant as out of stock if quantity reaches 0
                    if (newQuantity === 0) {
                        product.variantValues[0].status = false;
                        console.log(`   🔴 Variant marked as OUT OF STOCK`);
                    }

                    // Use markModified to ensure Mongoose tracks the nested array change
                    product.markModified('variantValues');
                } else {
                    // Update multi-variant product
                    product.variantValues[variantIndex].Quantity = newQuantity;

                    // Optional: Mark variant as out of stock if quantity reaches 0
                    if (newQuantity === 0) {
                        product.variantValues[variantIndex].status = false;
                        console.log(`   🔴 Variant marked as OUT OF STOCK`);
                    }

                    // Use markModified to ensure Mongoose tracks the nested array change
                    product.markModified('variantValues');
                }

                // Save the product
                await product.save();

                updateResults.push({
                    productName: product.name,
                    variantName: variant.name,
                    SKU: variant.SKU,
                    previousQuantity: currentQuantity,
                    reducedBy: qty,
                    newQuantity: newQuantity,
                    markedOutOfStock: newQuantity === 0
                });

                console.log(`   ✅ Successfully updated`);

            } catch (itemError) {
                console.error(`❌ Error processing item:`, itemError);
                // Continue with next item even if one fails
            }
        }

        console.log(`\n✅ Quantity reduction complete!`);
        console.log(`   Successfully updated: ${updateResults.length} variants`);

        return updateResults;

    } catch (error) {
        console.error("❌ Error in reduceVariantQuantities:", error);
        throw error;
    }
};

// ============================================================================
// HELPER FUNCTIONS - Order Calculations
// ============================================================================

/**
 * Calculate discount amount based on coupon type
 * @param {number} totalValue - The order total value
 * @param {Object} coupon - The coupon object
 * @returns {number} Discount amount
 */
const calculateDiscount = (totalValue, coupon) => {
    if (!coupon) return 0;

    if (coupon.discount_type === "flat") {
        return coupon.discount;
    } else if (coupon.discount_type === "percentage") {
        const percentageDiscount = (totalValue * coupon.discount) / 100;
        return coupon.upto ? Math.min(percentageDiscount, coupon.upto) : percentageDiscount;
    }

    return 0;
};

/**
 * Escape string for safe use inside RegExp (order number prefix).
 */
function escapeRegexForOrderPrefix(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Generate next order number for the current year (prefix from admin Email templates).
 * Pattern: {PREFIX}{YYYY}{NNNN} e.g. Z20260001, A20260001
 * @returns {Promise<string>} New order number
 */
const generateOrderNumber = async () => {
    const prefix = await getOrderNumberPrefixForGeneration();
    const currentYear = new Date().getFullYear();
    const yearStr = String(currentYear);
    const headerLen = prefix.length + yearStr.length;
    const pattern = new RegExp(`^${escapeRegexForOrderPrefix(prefix)}${yearStr}`);

    const lastOrder = await Order.findOne({ orderNumber: pattern })
        .sort({ orderNumber: -1 })
        .exec();

    if (lastOrder && lastOrder.orderNumber && lastOrder.orderNumber.length >= headerLen) {
        const lastOrderNumber = parseInt(lastOrder.orderNumber.slice(headerLen), 10);
        if (!Number.isNaN(lastOrderNumber)) {
            return `${prefix}${yearStr}${String(lastOrderNumber + 1).padStart(4, '0')}`;
        }
    }
    return `${prefix}${yearStr}0001`;
};

// ============================================================================
// HELPER FUNCTIONS - Email Templates
// ============================================================================

/**
 * Generate cart items HTML for email template
 * @param {Array} cart - The cart items
 * @returns {string} HTML string
 */
const FALLBACK_EMAIL_TYPO_P =
    "font-family: 'Roboto', Arial, Helvetica, sans-serif; font-weight: 400; font-style: normal;";

const generateCartItemsHTML = (cart, branding) => {
    const b = branding || {};
    const fp = b.typo_p || FALLBACK_EMAIL_TYPO_P;
    const fh3 = b.typo_h3 || fp;
    const accent = b.primaryHex || '#25af60';
    const td = b.textDark || 'rgb(29, 52, 37)';
    const tdMuted = b.textDarkMutedRgba || 'rgba(29, 52, 37, 0.65)';
    const tradeBg = b.tradeInPanelBg || '#f0fdf4';
    return cart.map(item => {
        // Check if this is a trade-in product - Display differently, no parsing needed
        if (item.isTradeIn || item.productId === 'trade-in') {
            return `
                <tr>
                    <td class="pc-w620-halign-left pc-w620-valign-middle pc-w620-width-100pc" align="left" valign="middle" style="padding: 20px 0px 20px 0px; border-bottom: 1px solid #e7e7d2b3; background-color: ${tradeBg};">
                        <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                            <tr>
                                <td valign="top" style="padding: 0px 0px 0px 0px;">
                                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                                        <tr>
                                            <td class="pc-w620-align-left" valign="top" style="padding: 0px 0px 0px 0px;">
                                                <div class="pc-font-alt" style="line-height: 24px; ${fh3}; font-size: 14px; color: ${accent};">
                                                    <div><span>Trade-In Device</span></div>
                                                </div>
                                                <div class="pc-font-alt" style="line-height: 24px; ${fh3}; font-size: 16px; color: #121212cc; margin-top: 5px;">
                                                    <div><span>${escapeHtml(item.name)}</span></div>
                                                </div>
                                                <div class="pc-font-alt" style="line-height: 24px; ${fp}; font-size: 14px; color: ${tdMuted};">
                                                    ${emailFieldPresent(item.tradeInData?.conditionName) ? `<div><span>Condition: ${escapeHtml(item.tradeInData.conditionName)}</span></div>` : ''}
                                                    <div><span>Trade-In Credit Applied</span></div>
                                                </div>
                                            </td>
                                        </tr>
                                    </table>
                                </td>
                            </tr>
                        </table>
                    </td>
                    <td class="pc-w620-halign-right pc-w620-valign-middle" align="right" valign="middle" style="padding: 0px 0px 0px 0px; border-bottom: 1px solid #e7e7d2b3; background-color: ${tradeBg};">
                        <div class="pc-font-alt" style="line-height: 22px; ${fh3}; font-size: 14px; color: ${accent};">
                            <div><span>Credit</span></div>
                        </div>
                    </td>
                </tr>
            `;
        }

        let variantImagePath = null;
        if (item.variantImages && item.variantImages.length > 0) {
            item.variantImages.forEach(image => {
                variantImagePath = image.path;
            });
        }

        return `
            <tr>
                <td class="pc-w620-halign-left pc-w620-valign-middle pc-w620-width-100pc" align="left" valign="middle" style="padding: 20px 0px 20px 0px; border-bottom: 1px solid #e7e7d2b3;">
                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                        <tr>
                            <td valign="top" style="padding: 0px 0px 0px 0px;">
                                <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                                    <tr>
                                        <td class="pc-w620-align-left" valign="top" style="padding: 0px 0px 0px 0px;">
                                            <table class="pc-w620-view-vertical pc-w620-align-left" border="0" cellpadding="0" cellspacing="0" role="presentation">
                                                <tr>
                                                    <th valign="top" style="font-weight: normal; text-align: left;">
                                                        <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                                                            <tr>
                                                                <td class="pc-w620-spacing-0-0-0-0" valign="top" style="padding: 0px 0px 0px 0px;">
                                                                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                                                                        <tr>
                                                                            <td class="pc-w620-padding-8-0-0-0 pc-w620-align-left" valign="top" style="padding: 28px 0px 0px 0px;">
                                                                                <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                                                                                    <tr>
                                                                                        <th class="pc-w620-align-left" align="left" valign="top" style="font-weight: normal; text-align: left; padding: 0px 0px 2px 0px;">
                                                                                            <table border="0" cellpadding="0" cellspacing="0" role="presentation" class="pc-w620-align-left" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                                                                                                <tr>
                                                                                                    <td valign="top" class="pc-w620-align-left" align="left" style="padding: 0px 0px 0px 0px;">
                                                                                                        <div class="pc-font-alt pc-w620-align-left pc-w620-fontSize-16 pc-w620-lineHeight-26" style="line-height: 24px; letter-spacing: -0px; ${fh3}; font-variant-ligatures: normal; color: #121212cc; text-align: left; text-align-last: left; font-size: 16px;">
                                                                                                            ${emailFieldPresent(item.productName) ? `<div><span>${escapeHtml(item.productName)}</span></div>` : ''}
                                                                                                        </div>
                                                                                                    </td>
                                                                                                </tr>
                                                                                            </table>
                                                                                        </th>
                                                                                    </tr>
                                                                                    <tr>
                                                                                        <th class="pc-w620-align-left" align="left" valign="top" style="font-weight: normal; text-align: left;">
                                                                                            <table border="0" cellpadding="0" cellspacing="0" role="presentation" class="pc-w620-align-left" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                                                                                                <tr>
                                                                                                    <td valign="top" class="pc-w620-align-left" align="left">
                                                                                                        <div class="pc-font-alt pc-w620-align-left" style="line-height: 24px; letter-spacing: -0px; ${fp}; font-variant-ligatures: normal; color: ${tdMuted}; text-align: left; text-align-last: left; font-size: 14px;">
                                                                                                            ${buildCartItemVariantDetailsHtml(item)}
                                                                                                            <div><span>Quantity: ${item.qty}</span></div>
                                                                                                        </div>
                                                                                                    </td>
                                                                                                </tr>
                                                                                            </table>
                                                                                        </th>
                                                                                    </tr>
                                                                                </table>
                                                                            </td>
                                                                        </tr>
                                                                    </table>
                                                                </td>
                                                            </tr>
                                                        </table>
                                                    </th>
                                                </tr>
                                            </table>
                                        </td>
                                    </tr>
                                </table>
                            </td>
                        </tr>
                    </table>
                </td>
                <td class="pc-w620-halign-right pc-w620-valign-middle" align="right" valign="middle" style="padding: 0px 0px 0px 0px; border-bottom: 1px solid #e7e7d2b3;">
                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                        <tr>
                            <td class="pc-w620-spacing-0-0-0-0 pc-w620-align-right" align="right" valign="top">
                                <table border="0" cellpadding="0" cellspacing="0" role="presentation" class="pc-w620-align-right" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                                    <tr>
                                        <td valign="top" class="pc-w620-padding-0-0-0-0 pc-w620-align-right" align="right">
                                            <div class="pc-font-alt pc-w620-align-right pc-w620-fontSize-16 pc-w620-lineHeight-20" style="line-height: 22px; letter-spacing: -0px; ${fh3}; font-variant-ligatures: normal; color: ${td}; text-align: right; text-align-last: right; font-size: 14px;">
                                                <div><span>£${item.salePrice}</span></div>
                                            </div>
                                        </td>
                                    </tr>
                                </table>
                            </td>
                        </tr>
                    </table>
                </td>
            </tr>
        `;
    }).join('');
};

/**
 * Generate email HTML for admin notification
 * @param {Object} params - Order parameters
 * @returns {string} HTML string
 */
const generateAdminEmailHTML = ({
    orderNumber,
    savedOrder,
    order,
    shippingInformation,
    contactInformation,
    totalOrderValue,
    coupon,
    discountAmount,
    discountedOrderValue,
    shippingMethod,
    cart,
    branding,
    footerAddressLine,
}) => {
    const deliveryPrice = getDeliveryPrice({ shippingMethod });
    const orderTotal = addDelivery(discountedOrderValue, { shippingMethod });
    const accent = branding?.primaryHex || '#25af60';
    const tradeBg = branding?.tradeInPanelBg || '#f0fdf4';
    const fp = branding?.typo_p || FALLBACK_EMAIL_TYPO_P;
    const fh1 = branding?.typo_h1 || fp;
    const fh2 = branding?.typo_h2 || fp;
    const fh3 = branding?.typo_h3 || fp;
    const fontLink = googleFontsLinkTag(branding?.googleFontsHref || '');
    const footerLineRaw =
        footerAddressLine != null && String(footerAddressLine).trim() !== ''
            ? String(footerAddressLine).trim()
            : ORDER_CONFIRMATION_DEFAULTS.footerAddressLine;
    const footerLineHtml = escapeHtml(footerLineRaw);
    return `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            ${fontLink}
            <style>
                body {
                    ${fp}
                    background-color: #f7f7f7;
                    margin: 0;
                    padding: 0;
                    color: #333;
                }
                .container {
                    max-width: 600px;
                    margin: 20px auto;
                    background-color: #ffffff;
                    padding: 20px;
                    border-radius: 8px;
                    box-shadow: 0 0 10px rgba(0, 0, 0, 0.1);
                }
                .header {
                    background-color: ${accent};
                    color: #ffffff;
                    padding: 10px 20px;
                    border-radius: 8px 8px 0 0;
                }
                .header h1 {
                    ${fh1}
                    margin: 0;
                    font-size: 24px;
                }
                .content {
                    padding: 20px;
                }
                .order-details {
                    margin-bottom: 20px;
                }
                .order-details h2 {
                    ${fh2}
                    font-size: 18px;
                    margin: 0;
                    color: ${accent};
                }
                .order-summary {
                    background-color: #f1f1f1;
                    padding: 10px;
                    border-radius: 8px;
                    margin-bottom: 20px;
                }
                .order-summary h3 {
                    ${fh3}
                    margin: 0 0 10px 0;
                }
                .order-summary p {
                    margin: 8px 0;
                }
                .footer {
                    ${fp}
                    font-size: 12px;
                    color: #777;
                    text-align: center;
                    margin-top: 20px;
                }
                .footer a {
                    color: ${accent};
                    text-decoration: none;
                }
            </style>
            <title>New Order Notification</title>
        </head>
        <body>
            <div class="container">
                <div class="header">
                    <h1>New Order Placed!</h1>
                </div>
                <div class="content">
                    <p>A new order has been placed by ${shippingInformation.firstName} ${shippingInformation.lastName}.</p>
                    <div class="order-details">
                        <h2>Order Number: ${orderNumber}</h2>
                        <p><strong>Order Date:</strong> ${(savedOrder || order).createdAt.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</p>
                        <p><strong>Order Status:</strong> ${(savedOrder || order).status}</p>
                        <p><strong>Customer Name:</strong> ${shippingInformation.firstName} ${shippingInformation.lastName}</p>
                        <p><strong>Email:</strong> ${contactInformation.email}</p>
                        <p><strong>Phone:</strong> ${shippingInformation.phoneNumber}</p>
                        <p><strong>Shipping Address:</strong> ${shippingInformation.address}, ${shippingInformation.city}, ${shippingInformation.postalCode}, ${shippingInformation.country}</p>
                        <p><strong>Subtotal:</strong> £${totalOrderValue.toFixed(2)}</p>
                        ${
                          coupon
                            ? `<p><strong>Coupon Applied:</strong> ${coupon.code} (${coupon.discount_type === 'flat' ? `£${coupon.discount} off` : `${coupon.discount}% off${coupon.upto ? ` (max £${coupon.upto})` : ''}`})</p>
                               <p><strong>Discount Amount:</strong> -£${discountAmount.toFixed(2)}</p>`
                            : ''
                        }
                        ${
                          deliveryPrice != null
                            ? `<p><strong>Delivery${emailFieldPresent(shippingMethod.name) ? ` (${escapeHtml(shippingMethod.name)})` : ''}:</strong> ${formatDeliveryPrice(deliveryPrice)}</p>`
                            : ''
                        }
                        <p><strong>Order Total:</strong> £${orderTotal.toFixed(2)}</p>
                    </div>

                    <div class="order-summary">
                        <h3>Order Details:</h3>
                        <ul>
                            ${cart.map(item => {
                                // Check if trade-in product - Display differently, skip parsing
                                if (item.isTradeIn || item.productId === 'trade-in') {
                                    return `
                                    <li style="background-color: ${tradeBg}; padding: 10px; border-left: 4px solid ${accent};">
                                        <strong style="color: ${accent};">Trade-In Device</strong> <br>
                                        <strong>Device:</strong> ${escapeHtml(item.name)} <br>
                                        ${emailFieldPresent(item.tradeInData?.conditionName) ? `<strong>Condition:</strong> ${escapeHtml(item.tradeInData.conditionName)} <br>` : ''}
                                        <strong>Trade-In Credit:</strong> Recorded for reference <br>
                                    </li>
                                    <br>
                                `;
                                }

                                return `
                                <li>
                                    ${buildAdminNewOrderCartItemHtml(item)}
                                </li>
                                <br>
                            `}).join('')}
                        </ul>
                    </div>
                </div>

                <div class="footer">
                    <p>${footerLineHtml}</p>
                </div>
            </div>
        </body>
        </html>
    `;
};

/**
 * Generate email HTML for customer notification
 * Trade-in products are excluded from customer emails
 * @param {Object} params - Order parameters
 * @returns {Promise<{ html: string, subject: string }>}
 */
const generateCustomerEmailHTML = async ({
  orderNumber,
  cart,
  totalOrderValue,
  coupon,
  discountAmount,
  discountedOrderValue,
  /** Delivery method that was priced and paid for, or null. */
  shippingMethod,
  totalItems,
  shippingInformation,
  contactInformation,
  branding: brandingParam,
  /** When set, avoids a second DB read (same payload as admin new-order footer). */
  confirmationCopy: confirmationCopyPreloaded,
}) => {
    const branding = brandingParam || (await getEmailBranding());
    const fp = branding.typo_p || FALLBACK_EMAIL_TYPO_P;
    const fh2 = branding.typo_h2 || fp;
    const fh3 = branding.typo_h3 || fp;
    const confirmationCopy =
        confirmationCopyPreloaded || (await getOrderConfirmationResolved());
    // Read the HTML email template
    // Template lives at repo root `email/`, not under `src/` (three levels up from `orderService/`)
    const emailTemplatePath = path.join(__dirname, '..', '..', '..', 'email', 'orderConfermation', 'index.html');
    let emailTemplate = fs.readFileSync(emailTemplatePath, 'utf8');
    emailTemplate = await applyEmailBrandingToHtml(emailTemplate, branding);
    emailTemplate = applyOrderConfirmationCopyToHtml(emailTemplate, confirmationCopy.fields);

    // Filter out trade-in products - customers don't need to see trade-in items in their order confirmation
    // Trade-in details are handled separately via external trade-in checkout
    const regularProductsOnly = cart.filter(item => !item.isTradeIn && item.productId !== 'trade-in');

    // Generate cart items HTML (excluding trade-ins)
    const cartItemsHTML = generateCartItemsHTML(regularProductsOnly, branding);
    emailTemplate = emailTemplate.replace('{{cartItems}}', cartItemsHTML);

    // Add order number
    const ordernumberHTML = `
        <div><span style="color: ${branding.textDark};">Confirmation number:</span><span style="color: ${branding.textDarkMutedRgba};"> </span><span style="color: ${branding.accentRgbCss};">${orderNumber}</span>
        </div>
    `;
    emailTemplate = emailTemplate.replace('{{ordernumber}}', ordernumberHTML);

    // Generate subtotal section
    const subtotal = `
         <tr>
                <td class="pc-w620-halign-left pc-w620-valign-middle pc-w620-width-100pc" align="left" valign="middle" style="padding: 20px 0px 20px 0px; border-bottom: 1px solid #e7e7d2cc;">
                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                    <tr>
                    <td class="pc-w620-align-left" align="left" valign="top" style="padding: 0px 0px 2px 0px;">
                    <table border="0" cellpadding="0" cellspacing="0" role="presentation" class="pc-w620-align-left" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                        <tr>
                        <td valign="top" class="pc-w620-align-left" align="left">
                        <div class="pc-font-alt pc-w620-align-left" style="line-height: 24px; letter-spacing: -0px; ${fp}; font-variant-ligatures: normal; color: #121212cc; text-align: left; text-align-last: left; font-size: 14px;">
                        <div><span>Subtotal</span>
                        </div>
                        </div>
                        </td>
                        </tr>
                    </table>
                    </td>
                    </tr>
                    </table>
                    ${coupon ? `
                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                    <tr>
                    <td class="pc-w620-align-left" align="left" valign="top" style="padding: 0px 0px 2px 0px;">
                    <table border="0" cellpadding="0" cellspacing="0" role="presentation" class="pc-w620-align-left" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                        <tr>
                        <td valign="top" class="pc-w620-align-left" align="left" style="padding: 0px 0px 0px 0px;">
                        <div class="pc-font-alt pc-w620-align-left pc-w620-lineHeight-24" style="line-height: 24px; letter-spacing: -0px; ${fp}; font-variant-ligatures: normal; color: ${branding.textDark}; text-align: left; text-align-last: left; font-size: 14px;">
                        <div><span>Discount (${coupon.code})</span>
                        </div>
                        </div>
                        </td>
                        </tr>
                    </table>
                    </td>
                    </tr>
                    </table>
                    ` : ''}
                </td>
                <td class="pc-w620-halign-right pc-w620-valign-middle" align="right" valign="bottom" style="padding: 0px 0px 20px 0px; border-bottom: 1px solid #e7e7d2cc;">
                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                    <tr>
                    <td class="pc-w620-spacing-0-0-0-40" valign="top" style="padding: 0px 0px 0px 0px;">
                    <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                        <tr>
                        <td class="pc-w620-padding-0-0-0-0" valign="top" align="right" style="padding: 0px 0px 0px 0px;">
                        <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
                        <tr>
                            <th align="right" valign="top" style="font-weight: normal; text-align: left; padding: 0px 0px 2px 0px;">
                            <table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                            <tr>
                            <td valign="top" align="right" style="padding: 0px 0px 0px 0px;">
                                <div class="pc-font-alt" style="line-height: 140%; letter-spacing: -0px; ${fh3}; font-variant-ligatures: normal; color: ${branding.textDark}; text-align: right; text-align-last: right; font-size: 16px;">
                                <div><span>£${totalOrderValue.toFixed(2)}</span>
                                </div>
                                </div>
                            </td>
                            </tr>
                            </table>
                            </th>
                        </tr>
                        ${coupon ? `
                        <tr>
                            <th class="pc-w620-spacing-0-0-2-0" align="right" valign="top" style="font-weight: normal; text-align: left; padding: 0px 0px 2px 0px;">
                            <table border="0" cellpadding="0" cellspacing="0" role="presentation" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                            <tr>
                            <td valign="top" class="pc-w620-padding-0-0-0-0" align="right" style="padding: 0px 0px 0px 0px;">
                                <div class="pc-font-alt" style="line-height: 140%; letter-spacing: 0px; ${fh3}; font-variant-ligatures: normal; color: #ff5c5c; text-align: right; text-align-last: right; font-size: 16px;">
                                <div><span>-£${discountAmount.toFixed(2)}</span>
                                </div>
                                </div>
                            </td>
                            </tr>
                            </table>
                            </th>
                        </tr>
                        ` : ''}
                        </table>
                        </td>
                        </tr>
                    </table>
                    </td>
                    </tr>
                    </table>
                </td>
                </tr>
     `;

    const deliveryPrice = getDeliveryPrice({ shippingMethod });
    const deliveryRow = deliveryPrice == null ? '' : `
        <tr>
            <td class="pc-w620-halign-left pc-w620-valign-middle" align="left" valign="middle" style="padding: 20px 0px 20px 0px; border-bottom: 1px solid #e7e7d2cc;">
                <div class="pc-font-alt pc-w620-align-left" style="line-height: 24px; letter-spacing: -0px; ${fp}; font-variant-ligatures: normal; color: #121212cc; text-align: left; text-align-last: left; font-size: 14px;">
                    <span>Delivery${emailFieldPresent(shippingMethod.name) ? ` (${escapeHtml(shippingMethod.name)})` : ''}</span>
                </div>
            </td>
            <td class="pc-w620-halign-right pc-w620-valign-middle" align="right" valign="middle" style="padding: 20px 0px 20px 0px; border-bottom: 1px solid #e7e7d2cc;">
                <div class="pc-font-alt" style="line-height: 140%; letter-spacing: -0px; ${fh3}; font-variant-ligatures: normal; color: ${branding.textDark}; text-align: right; text-align-last: right; font-size: 16px;">
                    <span>${formatDeliveryPrice(deliveryPrice)}</span>
                </div>
            </td>
        </tr>
    `;
    const orderTotal = addDelivery(discountedOrderValue, { shippingMethod });

    emailTemplate = emailTemplate.replace('{{subtotal}}', () => subtotal + deliveryRow);

    // Generate complete total section
    const completetotal = `
        <tr align="left" valign="middle">
        <td class="pc-w620-halign-left pc-w620-valign-middle pc-w620-width-100pc" align="left" valign="middle" style="padding: 20px 0px 20px 0px;">
            <table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation">
            <tr>
            <td class="pc-w620-spacing-20-0-0-0 pc-w620-align-left" align="left" valign="top">
            <table border="0" cellpadding="0" cellspacing="0" role="presentation" class="pc-w620-align-left" width="100%" style="border-collapse: separate; border-spacing: 0; margin-right: auto; margin-left: auto;">
                <tr>
                <td valign="top" class="pc-w620-padding-0-0-0-0 pc-w620-align-left" align="left">
                <div class="pc-font-alt pc-w620-align-left pc-w620-fontSize-16 pc-w620-lineHeight-20" style="line-height: 22px; letter-spacing: -0px; ${fh2}; font-variant-ligatures: normal; color: ${branding.textDark}; text-align: left; text-align-last: left; font-size: 16px;">
              <div><span>Total (${totalItems} item${totalItems > 1 ? 's' : ''})</span></div>
              ${coupon ? `<div style="font-size: 14px; font-weight: 600; color: ${branding.primaryHex}; margin-top: 5px;"><span>You saved £${discountAmount.toFixed(2)}!</span></div>` : ''}
              <div style="font-size: 18px; font-weight: 800; color: ${branding.textDark}; margin-top: 8px;"><span>Total Price: £${orderTotal.toFixed(2)}</span></div>
                </div>
                </div>
                </td>
                </tr>
            </table>
            </td>
            </tr>
            </table>
        </td>
        </tr>
    `;
    emailTemplate = emailTemplate.replace('{{completetotal}}', completetotal);

    return { html: emailTemplate, subject: confirmationCopy.subject };
};

/**
 * Apply optional marketing attribution and customerKey to an order document.
 * @param {import('mongoose').Document} orderDoc
 * @param {{ marketingAttributionRaw?: object, contactInformation?: object, isCreate: boolean, conversionConsent?: object }} options
 */
function applyMarketingFields(orderDoc, { marketingAttributionRaw, contactInformation, shippingInformation, isCreate, orderNumber, conversionConsent }) {
    const normalizedAttribution = normalizeMarketingAttribution(marketingAttributionRaw);
    const customerKey = buildCustomerKey({
        userId: contactInformation?.userId,
        email: contactInformation?.email,
    });
    const marketingUserData = buildMarketingUserDataHashes({
        email: contactInformation?.email,
        phone: shippingInformation?.phoneNumber,
    });

    const snapshot = {
        analytics:
            conversionConsent?.analytics === true ||
            marketingAttributionRaw?.consent?.analytics === true,
        marketing:
            conversionConsent?.marketing === true ||
            marketingAttributionRaw?.consent?.marketing === true,
    };
    // Snapshot from this request (payment time). Never default to true.
    orderDoc.conversionConsent = snapshot;
    if (!orderDoc.conversionTracking?.eventId) {
        orderDoc.conversionTracking = {
            ...(orderDoc.conversionTracking ? orderDoc.conversionTracking.toObject?.() || orderDoc.conversionTracking : {}),
            eventId: orderNumber || orderDoc.orderNumber,
        };
    }

    if (isCreate) {
        const rawPresent =
            marketingAttributionRaw != null &&
            typeof marketingAttributionRaw === 'object' &&
            !Array.isArray(marketingAttributionRaw) &&
            Object.keys(marketingAttributionRaw).length > 0;
        if (!rawPresent) {
            logMarketingAttributionMissing({
                orderNumber: orderNumber || orderDoc.orderNumber,
            });
        }
        orderDoc.marketingAttribution = normalizedAttribution;
        if (customerKey) orderDoc.customerKey = customerKey;
        if (marketingUserData) orderDoc.marketingUserData = marketingUserData;
        logMarketingAttributionTrace({
            orderNumber: orderNumber || orderDoc.orderNumber,
            raw: marketingAttributionRaw,
            normalized: normalizedAttribution,
            isCreate: true,
        });
        return;
    }

    if (shouldApplyMarketingAttribution(orderDoc)) {
        orderDoc.marketingAttribution = normalizedAttribution;
        logMarketingAttributionTrace({
            orderNumber: orderNumber || orderDoc.orderNumber,
            raw: marketingAttributionRaw,
            normalized: normalizedAttribution,
            isCreate: false,
        });
    } else if (marketingAttributionRaw) {
        logMarketingAttributionTrace({
            orderNumber: orderNumber || orderDoc.orderNumber,
            raw: marketingAttributionRaw,
            normalized: normalizedAttribution,
            isCreate: false,
            skippedUpdate: true,
        });
    }
    if (!orderDoc.customerKey && customerKey) {
        orderDoc.customerKey = customerKey;
    }
    if (!orderDoc.marketingUserData && marketingUserData) {
        orderDoc.marketingUserData = marketingUserData;
    }
}

// ============================================================================
// HELPER FUNCTIONS - Paid order fulfilment
// ============================================================================

/** True when this order was already confirmed by this exact payment. */
const isConfirmedByPayment = (order, paymentIntentId) =>
    Boolean(
        order &&
        paymentIntentId &&
        order.status !== 'Failed' &&
        order.paymentDetails?.paymentIntentId === paymentIntentId
    );

/**
 * Work out subtotal, discount and coupon from a saved order.
 * `totalOrderValue` is the products total after discount, so the discount is
 * whatever the server-priced cart adds up to beyond it.
 */
const pricingFromOrder = (order) => {
    const total = Number(order.totalOrderValue) || 0;
    const cartSubtotal = (order.cart || [])
        .filter((item) => !item.isTradeIn && item.productId !== 'trade-in')
        .reduce((sum, item) => sum + (Number(item.salePrice) || 0) * (Number(item.qty) || 0), 0);
    const discountAmount = Math.max(0, Math.round((cartSubtotal - total) * 100) / 100);
    const coupon = discountAmount > 0 ? order.coupon?.[0] || null : null;

    return {
        productSubtotal: coupon ? Math.round(cartSubtotal * 100) / 100 : total,
        discountAmount: coupon ? discountAmount : 0,
        coupon,
    };
};

/**
 * Reduce stock, record coupon usage and send the confirmation emails.
 *
 * Both the browser (createOrderService) and the Stripe webhook can confirm a
 * payment. Call this only from the one that moved the order from 'Failed' to
 * 'Pending' with a conditional update, so it runs exactly once per order.
 * Never throws: the customer has paid, so the order stands either way.
 */
const fulfilPaidOrder = async (order, options = {}) => {
    const pricing = options.productSubtotal === undefined ? pricingFromOrder(order) : options;
    const { productSubtotal, discountAmount, coupon } = pricing;
    const cart = order.cart || [];
    const contactInformation = order.contactDetails || {};
    const userId = options.userId || contactInformation.userId;
    const auditFulfilmentFailure = (error, entry) => auditFailure({
        req: options.req,
        flow: 'shop',
        error,
        stage: 'complete',
        severity: 'critical',
        orderNumber: order.orderNumber,
        customerEmail: contactInformation.email,
        data: { itemCount: cart.length },
        ...entry,
    });

    try {
        console.log(`\n🎯 Order ${order.orderNumber} is paid - reducing variant quantities`);
        const reductionResults = await reduceVariantQuantities(cart);
        reductionResults.forEach(result => {
            console.log(`   - ${result.productName} (${result.SKU}): ${result.previousQuantity} → ${result.newQuantity}`);
        });
    } catch (error) {
        console.error(`❌ Error reducing quantities for order ${order.orderNumber}:`, error);
        // Stock is now out of step with what was actually sold, and that has
        // to be visible to somebody.
        auditFulfilmentFailure(error, {
            event: 'shop.inventory.reduction_failed',
            failureReason: 'Stock could not be reduced for a paid order',
            message: `PAID BUT STOCK NOT REDUCED - ${order.orderNumber} may now oversell`,
        });
    }

    if (coupon) {
        await updateCouponUsage(coupon.code, userId, order.orderNumber);
    }

    try {
        await sendOrderConfirmationEmails(order, { productSubtotal, discountAmount, coupon });
    } catch (error) {
        console.error(`❌ Error preparing emails for order ${order.orderNumber}:`, error);
        auditFulfilmentFailure(error, {
            event: 'shop.order.confirmation_email_failed',
            failureReason: 'Confirmation emails could not be prepared for a paid order',
            message: `PAID BUT NOT EMAILED - ${order.orderNumber}`,
        });
    }

    scheduleServerConversions(order);
};

/** Customer confirmation, receipt and new-order alert. Sending never blocks the order. */
const sendOrderConfirmationEmails = async (order, { productSubtotal, discountAmount, coupon }) => {
    const { orderNumber } = order;
    const cart = order.cart || [];
    const contactInformation = order.contactDetails || {};
    const branding = await getEmailBranding();
    const confirmationCopy = await getOrderConfirmationResolved();
    // Exclude trade-in products (they're not physical items being shipped)
    const totalItems = cart
        .filter(item => !item.isTradeIn && item.productId !== 'trade-in')
        .reduce((sum, item) => sum + (item.qty || 0), 0);

    const emailData = {
        orderNumber,
        cart,
        totalOrderValue: productSubtotal,
        coupon,
        discountAmount,
        discountedOrderValue: order.totalOrderValue,
        shippingMethod: getDeliveryPrice(order) === null ? null : order.shippingMethod,
        shippingInformation: order.shippingDetails || {},
        contactInformation,
        branding,
    };

    const { html: customerEmailHTML, subject: customerEmailSubject } =
        await generateCustomerEmailHTML({ ...emailData, totalItems, confirmationCopy });

    const orderCcBcc = await getOrderConfirmationCcAndBcc();
    const mailOptionsCustomer = {
        to: contactInformation.email,
        subject: customerEmailSubject,
        html: customerEmailHTML
    };
    if (orderCcBcc.cc) mailOptionsCustomer.cc = orderCcBcc.cc;
    if (orderCcBcc.bcc) mailOptionsCustomer.bcc = orderCcBcc.bcc;

    // Email options for the store (new-order alert; recipient from SMTP settings or env)
    const mailOptionsOwner = {
        to: await getOrderNotifyRecipientEmail(),
        subject: `New Order Received - ${orderNumber}`,
        html: generateAdminEmailHTML({
            ...emailData,
            order,
            footerAddressLine: confirmationCopy.fields.footerAddressLine,
        })
    };

    sendMail(mailOptionsCustomer).then(
        (info) => console.log('Order confirmation email sent to customer: ' + (info.response || info.messageId)),
        (error) => console.log("Error sending order confirmation email to customer:", error)
    );

    const sendLegacyOwnerEmail = () =>
        sendMail(mailOptionsOwner).then(
            (info) => console.log('Order confirmation email sent to owner: ' + (info.response || info.messageId)),
            (error) => console.log("Error sending order confirmation email to owner:", error)
        );

    // Purchase receipt (customer) + seller invoice (admin) — Email templates → Receipt / invoice.
    // The seller invoice replaces the basic "New order" admin email; if it is switched off or
    // fails to send, the legacy admin email goes out instead. Never blocks the order.
    (async () => {
        let sellerInvoiceOn = false;
        try {
            sellerInvoiceOn = await isSellerInvoiceEnabled();
        } catch {
            sellerInvoiceOn = false;
        }
        const receipt = await notifyPurchaseReceipt(order, { includeAdmin: sellerInvoiceOn });
        if (!sellerInvoiceOn || !receipt?.admin) await sendLegacyOwnerEmail();
    })().catch((err) => console.error('Receipt / seller invoice emails failed:', err));
};

// ============================================================================
// MAIN SERVICE - Create Order
// ============================================================================

/**
 * Main service function to create or update an order
 * @param {Object} orderData - Order data containing cart, shipping, contact info, etc.
 * @returns {Promise<Object>} Result object with success status and order data
 */
const createOrderService = async (orderData, req = null) => {
    // Shop checkout gets the same forensic trail the booking flow already has:
    // every rejection reason is recorded, so "why did this customer not get
    // their order?" is answerable without asking them.
    const elapsed = startTimer();
    const shopAudit = (fn, entry) => fn({
        req,
        flow: 'shop',
        durationMs: elapsed(),
        customerEmail: orderData?.contactInformation?.email,
        customerName: orderData?.contactInformation?.name,
        orderNumber: orderData?.orderNumber || undefined,
        ...entry,
    });

    auditStarted({
        req,
        flow: 'shop',
        event: 'shop.order.requested',
        stage: 'booking_create',
        message: 'Customer submitted an order',
        customerEmail: orderData?.contactInformation?.email,
        customerName: orderData?.contactInformation?.name,
        orderNumber: orderData?.orderNumber || undefined,
        data: {
            itemCount: Array.isArray(orderData?.cart) ? orderData.cart.length : 0,
            requestedStatus: orderData?.status,
            couponCode: orderData?.coupon?.code || orderData?.coupon || undefined,
            hasPaymentDetails: Boolean(orderData?.paymentDetails),
        },
    });

    const alreadyConfirmed = (order) => {
        shopAudit(auditSuccess, {
            event: 'shop.order.already_confirmed',
            stage: 'complete',
            message: `Repeat submission for ${order.orderNumber} - returned the existing order`,
            orderNumber: order.orderNumber,
            paymentIntentId: order.paymentDetails?.paymentIntentId,
            httpStatus: 200,
        });
        return {
            success: true,
            message: 'Order already confirmed',
            order,
            orderNumber: order.orderNumber,
            status: 200,
        };
    };

    try {
        let {
            cart,
            shippingInformation,
            contactInformation,
            coupon,
            paymentDetails,
            orderNumber,
            status,
            shippingMethod,
            marketingAttribution,
            conversionConsent,
        } = orderData;

        // Guide §6.6 — merge top-level conversionConsent into attribution.consent when present.
        if (
            conversionConsent &&
            typeof conversionConsent === 'object' &&
            !Array.isArray(conversionConsent)
        ) {
            const base =
                marketingAttribution && typeof marketingAttribution === 'object'
                    ? { ...marketingAttribution }
                    : {};
            marketingAttribution = {
                ...base,
                consent: {
                    ...(base.consent && typeof base.consent === 'object' ? base.consent : {}),
                    analytics: conversionConsent.analytics === true,
                    marketing: conversionConsent.marketing === true,
                    capturedAt:
                        (base.consent && base.consent.capturedAt) || new Date().toISOString(),
                },
            };
        }

        // ====================================================================
        // STEP 1: Validate Cart
        // ====================================================================
        if (!cart || cart.length === 0) {
            shopAudit(auditBlocked, {
                event: 'shop.order.blocked',
                stage: 'details',
                failureReason: 'Cart is empty',
                message: 'Order rejected before pricing — the cart had no items',
                httpStatus: 400,
            });
            return {
                success: false,
                message: "Cart is empty",
                status: 400
            };
        }

        const incomingPaymentIntentId = extractPaymentIntentId(paymentDetails);

        // Idempotent: same payment already confirmed on this order, usually by the
        // Stripe webhook. Checked before pricing, because fulfilment may have used
        // up the coupon or the last item and would make a paid order look invalid.
        if (orderNumber && incomingPaymentIntentId) {
            const existing = await Order.findOne({ orderNumber });
            const sameCustomer =
                String(existing?.contactDetails?.email || '').trim().toLowerCase() ===
                String(contactInformation?.email || '').trim().toLowerCase();
            if (sameCustomer && isConfirmedByPayment(existing, incomingPaymentIntentId)) {
                return alreadyConfirmed(existing);
            }
        }

        const checkout = await computeCheckoutTotal({
            req: req || {},
            cartItems: cart,
            couponInput: coupon,
            shippingMethodInput: shippingMethod,
        });

        const pricingResult = checkout.pricingResult || checkout;
        const pricingLog = {
            event: 'PRICING_ORDER_CREATE',
            orderNumber: orderNumber || null,
            clientSubtotal: pricingResult.clientSubtotal,
            serverSubtotal: pricingResult.serverSubtotal,
            subtotalDelta: pricingResult.subtotalDelta,
            usedServerAmount: Boolean(checkout.ok),
            mismatchBlocked: !checkout.ok && checkout.error === 'PRICE_MISMATCH',
            finalTotal: checkout.ok ? checkout.finalTotal : null,
        };

        if (!checkout.ok) {
            console.warn(JSON.stringify({
                ...pricingLog,
                code: checkout.error,
            }));

            if (checkout.error === 'PRICE_MISMATCH') {
                // The client asked to pay a different total than the server
                // computed — the tampering signal worth keeping forever.
                shopAudit(auditBlocked, {
                    event: 'shop.order.blocked',
                    stage: 'details',
                    severity: 'warn',
                    failureReason: 'PRICE_MISMATCH',
                    message: 'Order blocked — client prices did not match server prices',
                    amount: pricingResult.clientSubtotal,
                    expectedAmount: pricingResult.serverSubtotal,
                    httpStatus: 409,
                    data: {
                        subtotalDelta: pricingResult.subtotalDelta,
                        mismatches: checkout.mismatches || [],
                    },
                });
                return {
                    success: false,
                    status: 409,
                    code: 'PRICE_MISMATCH',
                    message: 'Some prices have changed. Please review your cart.',
                    serverLines: checkout.serverLines || [],
                    mismatches: checkout.mismatches || [],
                };
            }

            if (checkout.error === 'COUPON_INVALID') {
                shopAudit(auditBlocked, {
                    event: 'shop.order.blocked',
                    stage: 'details',
                    failureReason: 'COUPON_INVALID',
                    message: checkout.message || 'Order blocked — invalid coupon',
                    httpStatus: 400,
                    data: { couponCode: coupon?.code || coupon || null },
                });
                return {
                    success: false,
                    status: 400,
                    code: 'COUPON_INVALID',
                    message: checkout.message || 'Invalid coupon.',
                };
            }

            if (checkout.error === 'SHIPPING_INVALID') {
                shopAudit(auditBlocked, {
                    event: 'shop.order.blocked',
                    stage: 'details',
                    failureReason: 'SHIPPING_INVALID',
                    message: checkout.message || 'Order blocked — invalid shipping method',
                    httpStatus: 400,
                });
                return {
                    success: false,
                    status: 400,
                    code: 'SHIPPING_INVALID',
                    message: checkout.message || 'Invalid shipping method.',
                };
            }

            shopAudit(auditBlocked, {
                event: 'shop.order.blocked',
                stage: 'details',
                failureReason: 'PRICING_UNRESOLVED',
                message: 'Order blocked — one or more cart items could not be priced',
                httpStatus: 400,
                data: { checkoutError: checkout.error || null },
            });
            return {
                success: false,
                status: 400,
                code: 'PRICING_UNRESOLVED',
                message: 'One or more cart items could not be priced.',
            };
        }

        console.log(JSON.stringify(pricingLog));

        if (checkout.pricingResult?.resolvedServerLines) {
            cart = applyServerPricesToCart(cart, checkout.pricingResult.resolvedServerLines);
        }

        const resolvedCoupon = checkout.coupon;
        const resolvedShippingMethod = checkout.shippingMethod;
        const totalOrderValue = checkout.productSubtotal;
        const discountAmount = checkout.totalDiscount;
        const discountedOrderValue = checkout.adjustedProductTotal;

        // ====================================================================
        // STEP 2: Payment verification (required before Pending / fulfillment)
        // ====================================================================
        const clientWantsPending = status === 'Pending';
        let effectiveStatus = 'Failed';
        let verifiedPaymentDetails = null;

        if (clientWantsPending) {
            const verification = await verifyPaymentForOrder({
                req: req || {},
                checkout,
                paymentDetails,
                orderNumber,
                contactInformation,
            });

            if (!verification.ok) {
                // Money did not check out: unverified, cancelled, wrong amount,
                // already-spent intent, or someone else's payment.
                shopAudit(auditFailure, {
                    event: 'shop.payment.verification_failed',
                    stage: 'payment_result',
                    severity: 'warn',
                    failureReason: verification.code,
                    message: verification.message || 'Payment could not be verified',
                    paymentIntentId: extractPaymentIntentId(paymentDetails) || undefined,
                    expectedAmount: checkout.finalTotal,
                    httpStatus: verification.status || 402,
                });
                return {
                    success: false,
                    status: verification.status || 402,
                    code: verification.code,
                    message: verification.message,
                };
            }

            effectiveStatus = 'Pending';
            verifiedPaymentDetails = verification.serverPaymentDetails;
        }

        // Never trust client status for fulfillment — only Failed or verified Pending
        if (status && status !== 'Failed' && status !== 'Pending') {
            effectiveStatus = 'Failed';
        }

        // ====================================================================
        // STEP 3: Log Cart Details
        // ====================================================================
        cart.forEach(product => {
            console.log(`Product Name: ${product.productName}`);
            if (product.variantImages && product.variantImages.length > 0) {
                product.variantImages.forEach(image => {
                    // console.log(`Variant Image Filename: ${image.filename}`);
                    // console.log(`Variant Image Path: ${image.path}`);
                });
            } else {
                console.log('No variant images available');
            }
        });

        // Calculate total items in cart - Exclude trade-in products (they're not physical items being shipped)
        const totalItems = cart
            .filter(item => !item.isTradeIn && item.productId !== 'trade-in')
            .reduce((sum, item) => sum + (item.qty || 0), 0);

        // ====================================================================
        // STEP 4: Create or Update Order
        // ====================================================================
        let order, newOrderNumber, savedOrder;

        if (orderNumber) {
            // UPDATE EXISTING ORDER
            order = await Order.findOne({ orderNumber: orderNumber });

            if (!order) {
                shopAudit(auditFailure, {
                    event: 'shop.order.not_found',
                    stage: 'booking_create',
                    failureReason: 'Order not found',
                    message: `Checkout referenced order ${orderNumber} which does not exist`,
                    httpStatus: 404,
                });
                return {
                    success: false,
                    message: "Order not found",
                    status: 404
                };
            }

            // The webhook may have confirmed this payment while it was being verified
            if (isConfirmedByPayment(order, incomingPaymentIntentId)) {
                return alreadyConfirmed(order);
            }

            if (order.status === 'Pending') {
                shopAudit(auditBlocked, {
                    event: 'shop.order.blocked',
                    stage: 'booking_create',
                    failureReason: 'Order is already pending',
                    message: `Order ${order.orderNumber} is already pending — refused a second payment`,
                    httpStatus: 400,
                });
                return {
                    success: false,
                    message: "Order is already pending",
                    status: 400
                };
            }

            // Only save if the status is still the one read above, so the webhook and
            // the browser can never both confirm (and fulfil) the same order.
            order.$where = { status: order.status };

            // Update the existing order details
            order.cart = cart;
            order.shippingDetails = shippingInformation;
            order.contactDetails = contactInformation;
            if (verifiedPaymentDetails) {
                order.paymentDetails = verifiedPaymentDetails;
            }
            if (resolvedShippingMethod) {
                order.shippingMethod = resolvedShippingMethod;
            }

            order.totalOrderValue = resolvedCoupon ? discountedOrderValue : totalOrderValue;
            order.coupon = resolvedCoupon || order.coupon;
            order.status = effectiveStatus;

            applyMarketingFields(order, {
                marketingAttributionRaw: marketingAttribution,
                contactInformation,
                shippingInformation,
                isCreate: false,
                orderNumber: order.orderNumber,
                conversionConsent,
            });

            // Save the updated order
            try {
                const updatedOrder = await order.save();
                console.log("Order updated:", updatedOrder);
            } catch (saveError) {
                if (saveError.name !== 'DocumentNotFoundError') throw saveError;

                const current = await Order.findOne({ orderNumber });
                if (isConfirmedByPayment(current, incomingPaymentIntentId)) {
                    return alreadyConfirmed(current);
                }
                shopAudit(auditBlocked, {
                    event: 'shop.order.blocked',
                    stage: 'booking_create',
                    failureReason: 'Order changed while it was being updated',
                    message: `Order ${orderNumber} changed status during checkout`,
                    httpStatus: 409,
                });
                return {
                    success: false,
                    message: 'This order has just been updated. Please refresh and try again.',
                    status: 409,
                };
            }

        } else {
            // CREATE NEW ORDER — never allow Pending without verified payment
            newOrderNumber = await generateOrderNumber();

            const newOrder = new Order({
                orderNumber: newOrderNumber,
                cart,
                shippingDetails: shippingInformation,
                contactDetails: contactInformation,
                paymentDetails: verifiedPaymentDetails || null,
                totalOrderValue: resolvedCoupon ? discountedOrderValue : totalOrderValue,
                coupon: resolvedCoupon,
                status: effectiveStatus,
                shippingMethod: resolvedShippingMethod || null,
            });

            applyMarketingFields(newOrder, {
                marketingAttributionRaw: marketingAttribution,
                contactInformation,
                shippingInformation,
                isCreate: true,
                orderNumber: newOrderNumber,
                conversionConsent,
            });

            // Save the new order to the database
            savedOrder = await newOrder.save();
            console.log("Order created:", savedOrder);
        }

        let order_number_fial = newOrderNumber || order.orderNumber;
        console.log("order_number_fial", order_number_fial);

        // Get the final order object for further processing
        const finalOrder = savedOrder || order;

        // Skip email generation for non-Pending orders (e.g., Failed status)
        if (finalOrder.status !== 'Pending') {
            console.log(`⏭️ Skipping email generation - Order ${finalOrder.orderNumber} status is ${finalOrder.status}`);

            shopAudit(auditSuccess, {
                event: 'shop.order.created_unpaid',
                stage: 'booking_create',
                message: `Order ${finalOrder.orderNumber} recorded with status ${finalOrder.status} - no payment captured`,
                orderNumber: finalOrder.orderNumber,
                amount: finalOrder.totalOrderValue,
                httpStatus: 201,
                data: { status: finalOrder.status },
            });

            return {
                success: true,
                message: 'Order created successfully',
                order: savedOrder,
                orderNumber: finalOrder.orderNumber,
                status: 201
            };
        }

        // ====================================================================
        // STEP 5: Fulfil the paid order (stock, coupon usage, emails)
        // ====================================================================
        // Calculate discount amount for email display (server-resolved)
        const emailDiscountAmount = discountAmount;
        const scope = buildPricingScope(req || {});

        await fulfilPaidOrder(finalOrder, {
            req,
            productSubtotal: totalOrderValue,
            discountAmount: emailDiscountAmount,
            coupon: resolvedCoupon,
            userId: scope.userId || contactInformation?.userId,
        });

        shopAudit(auditSuccess, {
            // Distinct from 'shop.order.completed', which the Stripe webhook
            // emits when the async confirmation lands — mirroring how the
            // booking flow separates create.succeeded from completed.
            event: 'shop.order.created',
            stage: 'complete',
            message: `Order ${finalOrder.orderNumber} placed and paid`,
            orderNumber: finalOrder.orderNumber,
            amount: finalOrder.totalOrderValue,
            paymentIntentId: verifiedPaymentDetails?.paymentIntentId || undefined,
            httpStatus: 201,
            data: {
                itemCount: totalItems,
                couponCode: resolvedCoupon?.code || null,
                discount: emailDiscountAmount || 0,
            },
        });

        return {
            success: true,
            message: 'Order created successfully',
            order: savedOrder,
            orderNumber: finalOrder.orderNumber,  // Include order number at root level
            status: 201
        };

    } catch (error) {
        if (error?.code === 11000 && /paymentDetails\.paymentIntentId/i.test(String(error.message))) {
            shopAudit(auditBlocked, {
                event: 'shop.order.duplicate_payment',
                stage: 'payment_result',
                severity: 'warn',
                failureReason: 'PAYMENT_ALREADY_USED',
                message: 'Blocked — this payment intent is already attached to another order',
                httpStatus: 409,
            });
            return {
                success: false,
                status: 409,
                code: 'PAYMENT_ALREADY_USED',
                message: 'This payment has already been used for another order.',
            };
        }
        console.error("Error creating order:", error);
        shopAudit(auditFailure, {
            error,
            event: 'shop.order.failed',
            stage: 'booking_create',
            severity: 'error',
            failureReason: 'Unhandled error while creating the order',
            message: 'Order creation threw — the customer saw a 500',
            httpStatus: 500,
        });
        return {
            success: false,
            message: error?.message || "Internal server error",
            status: 500
        };
    }
};

module.exports = createOrderService;
module.exports.fulfilPaidOrder = fulfilPaidOrder;
module.exports.pricingFromOrder = pricingFromOrder;
module.exports.isConfirmedByPayment = isConfirmedByPayment;
module.exports.generateOrderNumber = generateOrderNumber;
module.exports.generateCustomerEmailHTML = generateCustomerEmailHTML;
module.exports.generateAdminEmailHTML = generateAdminEmailHTML;
