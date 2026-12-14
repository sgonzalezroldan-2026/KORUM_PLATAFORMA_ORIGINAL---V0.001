'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';

/**
 * Al suprimir la cuenta en *Privacidad y acceso*, el resto de la página (email, permisos, copia de los datos, llaves, idioma) deja de tener sentido: se quita y
 * queda solo la confirmación (Sprint 5.24b, P26).
 */
const AccountErasedContext = createContext<{ erased: boolean; markErased: () => void }>({ erased: false, markErased: () => undefined });

export function AccountErasedProvider({ children }: { children: ReactNode }) {
  const [erased, setErased] = useState(false);
  return <AccountErasedContext value={{ erased, markErased: () => setErased(true) }}>{children}</AccountErasedContext>;
}

export const useAccountErased = () => useContext(AccountErasedContext).erased;

export const useMarkAccountErased = () => useContext(AccountErasedContext).markErased;

export function HideWhenErased({ children }: { children: ReactNode }) {
  return useContext(AccountErasedContext).erased ? null : <>{children}</>;
}
