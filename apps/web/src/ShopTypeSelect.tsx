import { shopTypes, type ShopType } from './words';

/** The "Kind of shop" choice, at sign-up and in Settings. */
export const ShopTypeSelect = ({ defaultValue }: { defaultValue?: ShopType }) => (
  <select name="shopType" defaultValue={defaultValue}>
    {Object.entries(shopTypes).map(([value, t]) => (
      <option key={value} value={value}>
        {t.label}
      </option>
    ))}
  </select>
);
