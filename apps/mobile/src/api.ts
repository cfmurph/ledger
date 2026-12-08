import { customerApi } from '@ledger/customer-api';
import * as SecureStore from 'expo-secure-store';

const TOKEN = 'customer_token';
// The iOS Simulator reaches the dev API on this Mac; set EXPO_PUBLIC_API_URL for a real phone and for release builds.
export const API_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000';

export const api = customerApi(API_URL, () => SecureStore.getItemAsync(TOKEN));
export const saveToken = (token: string) => SecureStore.setItemAsync(TOKEN, token);
export const clearToken = () => SecureStore.deleteItemAsync(TOKEN);
