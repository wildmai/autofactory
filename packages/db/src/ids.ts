import { uuidv7 } from 'uuidv7';

/** All primary keys are UUID v7 (section 1, conventions). */
export const newId = (): string => uuidv7();
