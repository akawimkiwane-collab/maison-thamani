import { persistentAtom } from '@nanostores/persistent';

export const cartItems = persistentAtom('maison-thamani-cart', [], {
  encode: JSON.stringify,
  decode: JSON.parse,
});

export function addToCart(product) {
  const items = cartItems.get();
  const existing = items.find((item) => item.id === product.id);

  if (existing) {
    cartItems.set(items.map((item) => item.id === product.id
      ? { ...item, quantity: item.quantity + 1 }
      : item));
    return;
  }

  cartItems.set([...items, {
    id: product.id,
    name: product.name,
    price: Number(product.price),
    main_image_url: product.main_image_url,
    slug: product.slug,
    quantity: 1,
  }]);
}

export function removeFromCart(productId) {
  cartItems.set(cartItems.get().filter((item) => item.id !== productId));
}

export function updateQuantity(productId, quantity) {
  const nextQuantity = Math.max(0, Number(quantity) || 0);
  if (nextQuantity === 0) {
    removeFromCart(productId);
    return;
  }

  cartItems.set(cartItems.get().map((item) => item.id === productId
    ? { ...item, quantity: nextQuantity }
    : item));
}

export function clearCart() {
  cartItems.set([]);
}
