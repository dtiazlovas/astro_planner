import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { getMode } from '../api'

// Whether this deployment refuses writes. The server enforces it; this only
// keeps the UI from offering what would be refused. Assumed read-only until the
// server says otherwise, so a write control never flashes up on a deployment
// that would refuse it. If the server can't be asked, the UI shows everything —
// a refused write still fails with the server's own message.
const ReadOnlyContext = createContext<boolean>(true)

export function ReadOnlyProvider({ children }: { children: ReactNode }) {
  const [readOnly, setReadOnly] = useState(true)
  useEffect(() => {
    getMode().then(m => setReadOnly(m.readOnly), () => setReadOnly(false))
  }, [])
  return <ReadOnlyContext.Provider value={readOnly}>{children}</ReadOnlyContext.Provider>
}

export const useReadOnly = (): boolean => useContext(ReadOnlyContext)
