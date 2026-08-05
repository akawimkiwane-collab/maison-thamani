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

export async function POST({ request }) {
  if (!supabaseUrl || !supabaseServiceKey) {
    return json({ success: false, message: 'Le service de commande est indisponible.' }, 503);
  }

  const supabase = getSupabase();
  const decrementedItems = [];
  let orderId = null;

  try {
    const payload = await request.json();
    const customer = payload?.customer;
    const cart = payload?.cart;

    if (!customer || !Array.isArray(cart) || cart.length === 0) {
      return json({ success: false, message: 'Les informations de commande sont incomplètes.' }, 400);
    }

    // Regroupe les doublons éventuels afin de vérifier et décrémenter une seule fois chaque produit.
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

      if (!product || product.status !== 'published') {
        throw new Error('PRODUCT_UNAVAILABLE');
      }
      if (!Number.isInteger(availableStock) || availableStock < quantity) {
        throw new StockError(product.name);
      }

      return {
        product,
        quantity,
        lineTotal: Number(product.price) * quantity,
      };
    });

    // Le filtre gte rend la décrémentation atomique côté PostgreSQL : une seconde commande
    // concurrente échoue si le stock a déjà été consommé.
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
        payment_method: customer.paymentMethod,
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

    return json({ success: true, orderNumber });
  } catch (error) {
    if (orderId) {
      await supabase.from('orders').delete().eq('id', orderId);
    }

    // Compensation si la commande ou ses lignes n’ont pas pu être créées.
    for (const { product, quantity } of decrementedItems) {
      const { error: restoreError } = await supabase
        .from('products')
        .update({ stock: Number(product.stock) })
        .eq('id', product.id);
      if (restoreError) console.error('Stock rollback error:', restoreError);
    }

    if (error instanceof StockError) {
      return json({ success: false, message: error.message }, 409);
    }
    if (error?.message === 'PRODUCT_UNAVAILABLE') {
      return json({ success: false, message: 'Une pièce du panier n’est plus disponible.' }, 409);
    }

    console.error('Checkout API error:', error);
    return json({ success: false, message: 'Impossible de finaliser la commande.' }, 500);
  }
}

export async function ALL({ request }) {
  if (request.method !== 'POST') return json({ success: false, message: 'Méthode non autorisée.' }, 405);
  return POST({ request });
}
