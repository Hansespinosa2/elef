export async function deleteActiveWorkSafely<T>(options: {
  blockInput(): () => void;
  flush(): Promise<boolean>;
  deleteWork(): Promise<T>;
  afterDelete(): void;
}): Promise<T> {
  const unblock = options.blockInput();
  try {
    if (!(await options.flush())) {
      throw new Error("Save or resolve changes before deleting the active Work.");
    }
    const result = await options.deleteWork();
    options.afterDelete();
    return result;
  } finally {
    unblock();
  }
}
