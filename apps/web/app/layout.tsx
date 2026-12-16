import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'ToonForge Studio',
  description: 'Make original sitcom-style cartoons from your own voice.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
