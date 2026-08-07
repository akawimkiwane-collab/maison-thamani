import { createClient } from '@supabase/supabase-js';

export const prerender = false;

const supabaseUrl = import.meta.env.SUPABASE_URL ?? import.meta.env.PUBLIC_SUPABASE_URL;
const supabaseServiceKey = import.meta.env.SUPABASE_SERVICE_KEY;

const getSupabase = () => {
  if (!supabaseUrl || !supabaseServiceKey) return null;
  return createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

class StockError extends Error {
  constructor(productName) {
    super(`Stock insuffisant pour ${productName}`);
    this.productName = productName;
  }
}

class PaymentError extends Error {}

const readJsonResponse = async (response) => {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { raw: text };
  }
};

const getPaymentMethod = (payload) => {
  const rawMethod = String(payload?.paymentMethod ?? payload?.customer?.paymentMethod ?? '').toLowerCase();
  if (['sumup', 'card', '2'].includes(rawMethod)) return 'sumup';
  if (['mvola', 'mvola_manual', '1'].includes(rawMethod)) return 'mvola';
  return null;
};

const createSumUpCheckout = async ({ orderId, orderNumber, total, request }) => {
  const apiKey = import.meta.env.SUMUP_API_KEY;
  const merchantCode = import.meta.env.SUMUP_MERCHANT_CODE;
  if (!apiKey || !merchantCode) {
    throw new PaymentError('La configuration SumUp est incomplète.');
  }

  const siteUrl = import.meta.env.PUBLIC_SITE_URL ?? new URL(request.url).origin;
  const response = await fetch('https://api.sumup.com/v0.1/checkouts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      checkout_reference: String(orderId),
      amount: Number(total.toFixed(2)),
      currency: 'EUR',
      merchant_code: merchantCode,
      description: `Commande ${orderNumber}`,
      return_url: `${siteUrl}/success?order=${encodeURIComponent(orderNumber)}`,
      hosted_checkout: { enabled: true },
    }),
  });

  const data = await readJsonResponse(response);
  if (!response.ok) {
    console.error('SumUp API error:', data);
    throw new PaymentError('La création du paiement par carte a échoué.');
  }

  const paymentUrl = data.checkout_url ?? data.hosted_checkout?.url ?? data.redirect_url;
  if (!paymentUrl) throw new PaymentError('SumUp n’a pas retourné de lien de paiement.');
  return { paymentUrl };
};

const createMvolaPayment = async ({ orderId, orderNumber, total, customer, request }) => {
  const consumerKey = import.meta.env.MVOLA_CONSUMER_KEY;
  const consumerSecret = import.meta.env.MVOLA_CONSUMER_SECRET;
  const tokenUrl = import.meta.env.MVOLA_TOKEN_URL;
  const paymentUrl = import.meta.env.MVOLA_PAYMENT_URL;
  const merchantNumber = import.meta.env.MVOLA_MERCHANT_NUMBER;

  if (!consumerKey || !consumerSecret || !tokenUrl || !paymentUrl || !merchantNumber) {
    throw new PaymentError('La configuration MVola est incomplète.');
  }

  const basicCredentials = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');
  const tokenResponse = await fetch(tokenUrl, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicCredentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: 'grant_type=client_credentials',
  });
  const tokenData = await readJsonResponse(tokenResponse);

  if (!tokenResponse.ok || !tokenData.access_token) {
    console.error('MVola token error:', tokenData);
    throw new PaymentError('L’authentification MVola a échoué.');
  }

  const siteUrl = import.meta.env.PUBLIC_SITE_URL ?? new URL(request.url).origin;
  const paymentResponse = await fetch(paymentUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(import.meta.env.MVOLA_CALLBACK_URL
        ? { 'X-Callback-URL': import.meta.env.MVOLA_CALLBACK_URL }
        : {}),
    },
    body: JSON.stringify({
      amount: Number(total.toFixed(2)),
      currency: 'EUR',
      externalTransactionId: String(orderId),
      merchantMsisdn: merchantNumber,
      customerMsisdn: customer.phone,
      description: `Commande ${orderNumber}`,
      returnUrl: `${siteUrl}/success?order=${encodeURIComponent(orderNumber)}`,
    }),
  });
  const paymentData = await readJsonResponse(paymentResponse);

  if (!paymentResponse.ok) {
    console.error('MVola payment error:', paymentData);
    throw new PaymentError('L’initiation du paiement MVola a échoué.');
  }

  return {
    paymentUrl: paymentData.paymentUrl ?? paymentData.redirectUrl ?? paymentData.redirect_url ?? null,
    paymentData,
  };
};

export async function POST({ request }) {
  if (!supabaseUrl || !supabaseServiceKey) {
    return json({ success: false, message: 'Le service de commande est indisponible.' }, 503);
  }

  const supabase = getSupabase();
  const decrementedItems = [];
  let orderId = null;

  const rollback = async () => {
    if (orderId) {
      await supabase.from('order_items').delete().eq('order_id', orderId);
      await supabase.from('orders').delete().eq('id', orderId);
    }

    for (const { product } of decrementedItems) {
      const { error } = await supabase
        .from('products')
        .update({ stock: Number(product.stock) })
        .eq('id', product.id);
      if (error) console.error('Stock rollback error:', error);
    }
  };

  try {
    const payload = await request.json();
    const customer = payload?.customer;
    const cart = payload?.cart;
    const paymentMethod = getPaymentMethod(payload);

    if (!customer || !Array.isArray(cart) || cart.length === 0) {
      return json({ success: false, message: 'Les informations de commande sont incomplètes.' }, 400);
    }
    if (!paymentMethod) {
      return json({ success: false, message: 'Le mode de paiement est invalide.' }, 400);
    }

    const quantitiesByProduct = new Map();
    for (const item of cart) {
      const productId = String(item.productId ?? item.id ?? '');
      const quantity = Number(item.quantity);
      if (!productId || !Number.isInteger(quantity) || quantity < 1) {
        return json({ success: false, message: 'Le panier contient une quantité invalide.' }, 400);
      }
      quantitiesByProduct.set(productId, (quantitiesByProduct.get(productId) ?? 0) + quantity);
    }

    const productIds = [...quantitiesByProduct.keys()];
    const { data: products, error: productsError } = await supabase
      .from('products')
      .select('id, name, price, status, stock')
      .in('id', productIds);
    if (productsError) throw productsError;

    const productsById = new Map((products ?? []).map((product) => [String(product.id), product]));
    if (productsById.size !== productIds.length) {
      return json({ success: false, message: 'Une pièce du panier n’est plus disponible.' }, 409);
    }

    const pricedItems = productIds.map((productId) => {
      const product = productsById.get(productId);
      const quantity = quantitiesByProduct.get(productId);
      const availableStock = Number(product.stock);
      if (!product || product.status !== 'published') throw new Error('PRODUCT_UNAVAILABLE');
      if (!Number.isInteger(availableStock) || availableStock < quantity) throw new StockError(product.name);
      return { product, quantity, lineTotal: Number(product.price) * quantity };
    });

    for (const { product, quantity } of pricedItems) {
      const nextStock = Number(product.stock) - quantity;
      const { data: updatedProduct, error: stockError } = await supabase
        .from('products')
        .update({ stock: nextStock })
        .eq('id', product.id)
        .gte('stock', quantity)
        .select('id')
        .maybeSingle();
      if (stockError) throw stockError;
      if (!updatedProduct) throw new StockError(product.name);
      decrementedItems.push({ product, quantity });
    }

    const subtotal = pricedItems.reduce((sum, item) => sum + item.lineTotal, 0);
    const orderNumber = `MT-${new Date().getFullYear()}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .insert({
        order_number: orderNumber,
        customer_name: customer.fullName,
        customer_email: customer.email,
        customer_phone: customer.phone,
        customer_country: customer.country,
        customer_city: customer.city,
        shipping_method: customer.shippingMethod,
        payment_method: paymentMethod,
        subtotal,
        total_amount: subtotal,
        payment_status: 'pending',
        order_status: 'pending',
      })
      .select('id')
      .single();
    if (orderError) throw orderError;
    orderId = order.id;

    const orderItems = pricedItems.map(({ product, quantity }) => ({
      order_id: order.id,
      product_id: product.id,
      product_name_snapshot: product.name,
      price_snapshot: Number(product.price),
      quantity,
    }));
    const { error: orderItemsError } = await supabase.from('order_items').insert(orderItems);
    if (orderItemsError) throw orderItemsError;

    const payment = paymentMethod === 'sumup'
      ? await createSumUpCheckout({ orderId: order.id, orderNumber, total: subtotal, request })
      : await createMvolaPayment({ orderId: order.id, orderNumber, total: subtotal, customer, request });

    return json({ success: true, orderNumber, paymentMethod, ...payment });
  } catch (error) {
    await rollback();
    if (error instanceof StockError) return json({ success: false, message: error.message }, 409);
    if (error?.message === 'PRODUCT_UNAVAILABLE') return json({ success: false, message: 'Une pièce du panier n’est plus disponible.' }, 409);
    if (error instanceof PaymentError) return json({ success: false, message: error.message }, 502);
    console.error('Checkout API error:', error);
    return json({ success: false, message: 'Impossible de finaliser la commande.' }, 500);
  }
}

export async function ALL({ request }) {
  if (request.method !== 'POST') return json({ success: false, message: 'Méthode non autorisée.' }, 405);
  return POST({ request });
}
// À l'intérieur de ta fonction de traitement dans src/pages/api/checkout.js

// ... [Ton code existant : Création de la commande et décrémentation des stocks] ...

if (paymentMethod === 'sumup') {
  try {
    // 1. On demande à SumUp de créer une session de paiement
    const sumupResponse = await fetch('https://api.sumup.com/v0.1/checkouts', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${import.meta.env.SUMUP_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount: totalAmount, // Le montant total calculé de ton panier
        currency: "EUR",
        checkout_reference: orderId, // L'ID généré par Supabase pour cette commande
        description: "Boutique en ligne Maison Thamani",
        return_url: "https://maison-thamani.vercel.app/success" // La page de remerciement
      })
    });

    const sumupData = await sumupResponse.json();

    if (!sumupResponse.ok) {
      throw new Error("Erreur lors de la création du lien SumUp");
    }

    // 2. On renvoie le lien magique au frontend
    return new Response(JSON.stringify({ 
      success: true, 
      paymentUrl: sumupData.checkout_url 
    }), { status: 200 });

  } catch (error) {
    // 3. EN CAS D'ERREUR : Rollback ! 
    // ... [Insère ici ton code Supabase pour annuler la commande et remettre le stock à +1] ...
    
    return new Response(JSON.stringify({ 
      error: "Le service de paiement est indisponible. Votre commande a été annulée." 
    }), { status: 500 });
  }
}