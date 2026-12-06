import type { ComponentType } from 'react';
/** Each feature may export a default UI module from modules/*.tsx. */
export interface UiModule { id: string; title: string; component: ComponentType }
