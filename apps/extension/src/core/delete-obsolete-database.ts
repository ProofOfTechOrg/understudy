export function deleteObsoleteDatabase(): Promise<void> {
  return new Promise((resolve) => {
    const fail = () => {
      console.warn("understudy: obsolete database deletion failed");
      resolve();
    };

    try {
      const request = indexedDB.deleteDatabase("understudy-payment-card-vault");
      request.onsuccess = () => resolve();
      request.onerror = fail;
      request.onblocked = () => {
        console.warn("understudy: obsolete database deletion blocked");
      };
    } catch {
      fail();
    }
  });
}
