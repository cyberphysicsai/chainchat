import { createRoot } from 'react-dom/client'
import { ChainChat } from './chainchat/ChainChat.js'
import { ensureKatex } from './services/markdown/katex.js'
import '@fontsource-variable/orbitron'
import '@fontsource-variable/manrope'
import '@fontsource/courier-prime/400.css'

ensureKatex()

createRoot(document.getElementById('root') as HTMLElement).render(<ChainChat />)
