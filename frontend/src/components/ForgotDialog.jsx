// "I have forgotten my password."
//
// There is no email anywhere in this stack, so there is no reset link to
// send and no automatic way back in. What there is instead is a person: the
// platform operator reads this, looks at the identity document, satisfies
// themselves that the business really is yours, and hands over a temporary
// password out of band.
//
// Two things the screen has to be honest about. It **tells you nothing**
// about whether the address has an account — same words either way, because
// a form that says "no such account" is a way to find out who has one. And
// the ID **goes to one person and is deleted** when they decide; it is not
// kept, and it is not in the folder product photos live in, which is
// readable by anyone who knows a filename.
import { useEffect, useRef, useState } from 'react';
import { api } from './../api.js';

const ID_KINDS = [
  "Driver's licence", 'Passport', 'National ID (PhilSys)', 'UMID',
  'Postal ID', 'Business permit', 'Other',
];

// Comfortably under the route's own cap, so the refusal happens here with a
// sentence rather than as a rejected request.
const MAX_BYTES = 4 * 1024 * 1024;

export default function ForgotDialog({ onClose, initialEmail = '' }) {
  const [email, setEmail] = useState(initialEmail);
  const [idKind, setIdKind] = useState(ID_KINDS[0]);
  const [note, setNote] = useState('');
  const [image, setImage] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [sent, setSent] = useState(null);
  const first = useRef(null);

  useEffect(() => { first.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const pick = (e) => {
    const file = e.target.files?.[0];
    setError(null);
    if (!file) { setImage(null); setPreview(null); return; }
    if (!/^image\/(png|jpe?g|webp|heic)$/i.test(file.type)) {
      setError('That has to be a photo — PNG, JPEG or WebP.');
      return;
    }
    if (file.size > MAX_BYTES) {
      setError('That photo is over 4 MB. A smaller one is fine.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => { setImage(reader.result); setPreview(reader.result); };
    reader.onerror = () => setError('Could not read that file.');
    reader.readAsDataURL(file);
  };

  const submit = async (e) => {
    e.preventDefault();
    if (busy || !email.trim() || !image) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api.forgotPassword({
        email: email.trim(), id_kind: idKind, note: note.trim(), id_image: image,
      });
      setSent(result.message ?? 'Your request has been filed.');
    } catch (err) {
      setError(err.message ?? 'Could not send that');
    } finally {
      setBusy(false);
    }
  };

  const field = 'w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 '
    + 'text-sm text-slate-100 outline-none focus:border-amber-500';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/85 p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="my-8 w-full max-w-md rounded-xl border border-slate-800 bg-slate-900 p-5">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-100">
            Forgotten your password
          </h2>
          <button onClick={onClose} aria-label="Close"
            className="shrink-0 text-slate-500 hover:text-slate-300">✕</button>
        </div>

        {sent ? (
          <div className="mt-4 space-y-3">
            <p className="rounded-lg border border-emerald-900 bg-emerald-950/50 p-3 text-sm text-emerald-200">
              {sent}
            </p>
            <p className="text-xs text-slate-500">
              Your ID is shown to the operator and deleted as soon as they
              decide. It is not kept and it is not sent anywhere else.
            </p>
            <button
              onClick={onClose}
              className="w-full rounded-lg bg-amber-500 px-3 py-2 text-sm font-medium text-slate-950 hover:bg-amber-400"
            >
              Close
            </button>
          </div>
        ) : (
          <form onSubmit={submit} className="mt-4 space-y-3">
            <p className="text-xs text-slate-500">
              There is no reset email here. A person checks this and gives you
              a new password directly, so they need to know the business is
              really yours.
            </p>

            <label className="block text-sm">
              <span className="text-slate-400">The email you sign in with</span>
              <input
                ref={first} type="email" required value={email}
                onChange={(e) => setEmail(e.target.value)}
                className={`mt-1 ${field}`}
              />
            </label>

            <label className="block text-sm">
              <span className="text-slate-400">What ID are you showing?</span>
              <select
                value={idKind} onChange={(e) => setIdKind(e.target.value)}
                className={`mt-1 ${field}`}
              >
                {ID_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </label>

            <label className="block text-sm">
              <span className="text-slate-400">A photo of it</span>
              <input
                type="file" accept="image/png,image/jpeg,image/webp,image/heic"
                onChange={pick}
                className="mt-1 w-full text-xs text-slate-400 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-800 file:px-3 file:py-2 file:text-xs file:text-slate-200"
              />
            </label>
            {preview && (
              <img
                src={preview} alt="The ID you are about to send"
                className="max-h-40 w-full rounded-lg border border-slate-800 object-contain"
              />
            )}

            <label className="block text-sm">
              <span className="text-slate-400">
                Anything that helps them place you{' '}
                <span className="text-slate-600">— optional</span>
              </span>
              <textarea
                rows={2} value={note} maxLength={1000}
                onChange={(e) => setNote(e.target.value)}
                placeholder="I run JL Salon in Cebu"
                className={`mt-1 ${field}`}
              />
            </label>

            {error && (
              <p className="rounded-lg border border-red-900 bg-red-950/50 p-2.5 text-sm text-red-200">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={busy || !email.trim() || !image}
              className="w-full rounded-lg bg-amber-500 px-3 py-2 text-sm font-medium text-slate-950 hover:bg-amber-400 disabled:opacity-50"
            >
              {busy ? 'Sending…' : 'Send it to the operator'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
