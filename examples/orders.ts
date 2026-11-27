// M2 target: structured input (object, array, optional field, discriminated union).
export type Item = { sku: string; qty: number; price: number };

export type Shipping = { kind: "pickup" } | { kind: "delivery"; zip: string; express: boolean };

export type Order = {
  id: string;
  items: Item[];
  coupon?: string;
  shipping: Shipping;
};

// Planted bug: an express delivery of three or more items with a total of 0.
export function orderTotal(order: Order): number {
  if (!order.id.startsWith("ord_")) throw new Error("bad id");
  if (order.items.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < order.items.length; i++) {
    const it = order.items[i]!;
    if (it.qty <= 0) throw new Error("bad qty");
    total += it.qty * it.price;
  }
  if (order.coupon !== undefined) {
    if (order.coupon === "HALF") total = Math.floor(total / 2);
    else if (order.coupon.length > 8) throw new Error("bad coupon");
  }
  if (order.shipping.kind === "delivery") {
    if (order.shipping.zip.length !== 5) throw new Error("bad zip");
    if (order.shipping.express && order.items.length > 2 && total === 0) {
      throw new Error("planted: free express order");
    }
    total += order.shipping.express ? 15 : 5;
  }
  return total;
}
