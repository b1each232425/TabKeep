export type Palette = {
  controls?: {
    shape: "cut" | "round" | "soft"
    surface: "outline" | "solid" | "flat"
    bar: string
    highlight: string
    divider: "solid" | "dots" | "dashed"
  } | null
  mode: "cover" | "immersive" | "minimal"
  background: string
  accent: string
  x: number
  y: number
}
export type NoteTheme = {
  archiveId?: string
  image: string
  palettes: Palette[]
  index: number
  simple?: boolean
  visibility?: number
}

export type ArchivedTheme = { name: string; theme: NoteTheme; created: number }

// 存档与便签分开保存，删除便签或切换主题都不会改变存档。
export function themeLibrary(change?: { add: ArchivedTheme } | { remove: string }): Promise<ArchivedTheme[]> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("tabkeep-theme-library", 1)
    opening.onupgradeneeded = () => opening.result.createObjectStore("archive", { keyPath: "name" })
    opening.onerror = () => reject(opening.error)
    opening.onsuccess = () => {
      const db = opening.result
      const tx = db.transaction("archive", change ? "readwrite" : "readonly")
      const store = tx.objectStore("archive")
      let items: ArchivedTheme[] = []
      if (change && "add" in change) {
        // 在同一写事务中分配名称，多个便签同时生成也不会覆盖旧主题。
        const keys = store.getAllKeys()
        keys.onsuccess = () => {
          const used = new Set(keys.result)
          const base = change.add.name
          let name = base
          for (let i = 2; used.has(name); i++) name = base + " · " + i
          store.add({ ...change.add, name })
        }
      } else {
        if (change) store.delete(change.remove)
        const list = store.getAll()
        list.onsuccess = () => { items = list.result }
      }
      tx.onabort = () => reject(tx.error)
      tx.oncomplete = () => {
        resolve(items.sort((a, b) => b.created - a.created))
        if (change) {
          const channel = new BroadcastChannel("note-theme-library")
          channel.postMessage("changed")
          channel.close()
        }
      }
      db.close()
    }
  })
}

export function themeRecord(id: string, update?: NoteTheme | null): Promise<NoteTheme | undefined> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("tabkeep-note-themes", 1)
    opening.onupgradeneeded = () => opening.result.createObjectStore("themes")
    opening.onerror = () => reject(opening.error)
    opening.onsuccess = () => {
      const db = opening.result
      const tx = db.transaction("themes", update === undefined ? "readonly" : "readwrite")
      const store = tx.objectStore("themes")
      const read = update === undefined ? store.get(id) : undefined
      if (update === null) store.delete(id)
      else if (update) store.put(update, id)
      tx.onabort = () => reject(tx.error)
      tx.oncomplete = () => {
        if (update !== undefined) {
          const channel = new BroadcastChannel("note-themes")
          channel.postMessage(id)
          channel.close()
        }
        resolve(read?.result)
      }
      db.close()
    }
  })
}
