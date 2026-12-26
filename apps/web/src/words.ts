import { createContext, useContext } from 'react';

export type ShopType = 'barber' | 'hair_salon';

/** What each kind of shop calls the people who serve customers. A new kind also needs a value in the API and the tenants.shop_type check. */
export const shopTypes: Record<ShopType, { label: string; worker: string; workers: string }> = {
  barber: { label: 'Barber shop', worker: 'barber', workers: 'barbers' },
  hair_salon: { label: 'Hair salon', worker: 'stylist', workers: 'stylists' },
};

/** The signed-in shop's kind; App provides it once the company has loaded. */
export const ShopTypeContext = createContext<ShopType>('barber');

const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

export function useWords() {
  const { worker, workers } = shopTypes[useContext(ShopTypeContext)];
  return { worker, workers, Worker: capital(worker), Workers: capital(workers) };
}
