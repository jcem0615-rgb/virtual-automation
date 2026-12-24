// Thin REST wrapper. Vite proxies /api to the backend in dev; in the container
// the frontend is served by nginx which proxies the same paths.
const BASE = import.meta.env.VITE_API_BASE ?? '';

// Raised when the session is gone, so App can drop straight back to sign-in.
export class Unauthorized extends Error {}

// Raised when the backend was not reachable at all — a different thing from
// the backend saying no, and worth saying differently. A dashboard deployed
// before its API exists hits this on the sign-in form, and "Failed to fetch"
// tells the person nothing about what to do next.
export class Unreachable extends Error {}

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      credentials: 'include',   // the session cookie
      headers: { 'content-type': 'application/json' },
      ...options,
    });
  } catch {
    throw new Unreachable('Cannot reach the Virtual Office API.'
      + ' The dashboard is up but its backend is not answering —'
      + ' check that it is running and that this site proxies /api to it.');
  }
  const text = await res.text();
  // Every route in this app answers JSON. Anything else did not come from the
  // backend at all — it is the proxy in front of it saying it could not reach
  // one, as an HTML or plain-text error page. Parsing that and letting the
  // parser's complaint reach the sign-in form tells the person nothing they
  // can act on, so the thing that actually went wrong is said instead.
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new Unreachable('Cannot reach the Virtual Office API.'
        + ` Something answered ${path} with ${res.status}, but not with JSON —`
        + ' so it was the proxy, not the backend. Check that the backend is'
        + ' running and that this site rewrites /api to it.');
    }
  }
  if (!res.ok) {
    const message = body?.error ?? `HTTP ${res.status}`;
    const err = res.status === 401 ? new Unauthorized(message) : new Error(message);
    err.status = res.status;
    err.detail = body?.detail;
    throw err;
  }
  return body;
}

const scope = (businessId) =>
  businessId && businessId !== 'all' ? `?business_id=${businessId}` : '';

export const api = {
  me: () => request('/api/auth/me'),
  login: (email, password) =>
    request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  state: (businessId) => request(`/api/state${scope(businessId)}`),
  approvals: (businessId, status = 'PENDING') => {
    const params = new URLSearchParams({ status });
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    return request(`/api/approvals?${params}`);
  },
  approve: (id) => request(`/api/approvals/${id}/approve`, { method: 'POST' }),
  // `remember` carries the reviewer's tick: keep this reason on the server so
  // the desk has it next time, or treat it as a one-off. The backend defaults
  // it to true, so an older caller that omits it still teaches the desk.
  reject: (id, feedback, remember = true) =>
    request(`/api/approvals/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ feedback, remember }),
    }),
  posts: (businessId, platform = 'all') => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (platform && platform !== 'all') params.set('platform', platform);
    return request(`/api/posts?${params}`);
  },
  // Writing one. It is a draft and reaches nobody — sending it is a separate
  // click, because that is the one that files an approval.
  createPost: (body) =>
    request('/api/posts', { method: 'POST', body: JSON.stringify(body) }),
  // Handing the writing to the Marketing desk instead. Comes back as soon as
  // the workflow has taken the job; the caption turns up in the queue.
  askMarketing: (body) =>
    request('/api/posts/ask', { method: 'POST', body: JSON.stringify(body) }),
  editPost: (id, body) =>
    request(`/api/posts/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  publishPost: (id, platforms) =>
    request(`/api/posts/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify(platforms ? { platforms } : {}),
    }),
  // Which desks this floor has, and which it could have back.
  departments: (businessId) => request(`/api/departments?business_id=${businessId}`),
  removeDesk: (agentId) => request(`/api/agents/${agentId}`, { method: 'DELETE' }),
  addDesk: (businessId, department) =>
    request('/api/agents', {
      method: 'POST',
      body: JSON.stringify({ business_id: businessId, department }),
    }),

  setSkill: (agentId, key, enabled) =>
    request(`/api/agents/${agentId}/skills/${key}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  accounts: (businessId, platform) => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (platform && platform !== 'all') params.set('platform', platform);
    return request(`/api/accounts?${params}`);
  },
  connectAccount: (body) =>
    request('/api/accounts', { method: 'POST', body: JSON.stringify(body) }),
  // Start the marketplace's own authorization. Comes back either with the
  // page to send the seller to, or with the reason it cannot and the fields
  // to ask for instead.
  authorizeAccount: (body) =>
    request('/api/accounts/authorize', { method: 'POST', body: JSON.stringify(body) }),
  updateAccount: (id, body) =>
    request(`/api/accounts/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  disconnectAccount: (id) => request(`/api/accounts/${id}`, { method: 'DELETE' }),

  products: (businessId, { platform, accountId } = {}) => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (accountId) params.set('account_id', accountId);
    else if (platform && platform !== 'all') params.set('platform', platform);
    return request(`/api/products?${params}`);
  },
  // A photo straight off the phone. The File is the whole body — no form
  // envelope — and the content-type header has to be the picture's own, not
  // JSON, so this one call goes round `request`.
  uploadImage: (businessId, file) =>
    request(`/api/uploads?business_id=${businessId}`, {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    }),
  createProduct: (body) =>
    request('/api/products', { method: 'POST', body: JSON.stringify(body) }),
  editProduct: (id, body) =>
    request(`/api/products/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  listProduct: (id, accountIds) =>
    request(`/api/products/${id}/publish`, {
      method: 'POST',
      body: JSON.stringify({ account_ids: accountIds }),
    }),
  // Hiding is not deleting: the shop keeps the listing and its reviews, the
  // buyer stops seeing it. Both directions file an approval like everything
  // else that reaches a marketplace.
  hideProduct: (id) => request(`/api/products/${id}/hide`, { method: 'POST' }),
  showProduct: (id) => request(`/api/products/${id}/show`, { method: 'POST' }),
  deleteProduct: (id) => request(`/api/products/${id}`, { method: 'DELETE' }),

  // "I have forgotten it." Unauthenticated, and it answers the same
  // whatever you type — the operator is the one who finds out.
  forgotPassword: (body) => request('/api/auth/forgot', {
    method: 'POST', body: JSON.stringify(body),
  }),

  // Your own password. The current one is required, and a change signs you
  // out everywhere else — see the route for why both.
  changePassword: (current, next) => request('/api/auth/password', {
    method: 'POST',
    body: JSON.stringify({ current_password: current, new_password: next }),
  }),

  // The people on the other end. A customer is one person across every
  // thread they have, so their history reads as one story rather than as
  // however many conversations the platforms happened to open.
  customers: (businessId, { desk, q: search } = {}) => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (desk) params.set('desk', desk);
    if (search) params.set('q', search);
    return request(`/api/customers?${params}`);
  },
  customer: (id) => request(`/api/customers/${id}`),
  // Who will handle them. An owner's call, and a note of intent: it does not
  // route a reply — the CRM desk still answers the inbox.
  assignCustomer: (id, agentId) =>
    request(`/api/customers/${id}/desk`, {
      method: 'PUT', body: JSON.stringify({ agent_id: agentId }),
    }),
  unassignCustomer: (id) =>
    request(`/api/customers/${id}/desk`, { method: 'DELETE' }),

  // A desk's own two pages: what it has done, and whose it looks after.
  agentHistory: (id) => request(`/api/agents/${id}/history`),
  agentCustomers: (id) => request(`/api/agents/${id}/customers`),

  // The lines a floor can be opened for, and what each desk would know. Read
  // by the operator's Open-a-floor dialog; opening one is
  // `platform.addBusiness`, because only the operator may.
  businessLines: () => request('/api/business-lines'),

  // Closing an office, or pausing what it costs. An owner's own two doors
  // out, and both are one-way for them: a closed floor leaves their scope,
  // so only the operator can open it again. `confirm` is the office name,
  // typed — a click is the wrong weight for something you cannot undo.
  closeOffice: (id, reason, confirm) =>
    request(`/api/businesses/${id}/close`, {
      method: 'POST', body: JSON.stringify({ reason, confirm }),
    }),

  // What this floor pays. An owner's read: a reviewer gets 403 and another
  // floor gets 404. Read-only — the operator sets the figures.
  subscription: (businessId) =>
    request(`/api/subscription?business_id=${businessId}`),

  // The inbox. Marketplace chat and DMs; there is no call anywhere, because
  // none of these platforms has one.
  inbox: (businessId, channel = 'all') => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (channel && channel !== 'all') params.set('channel', channel);
    return request(`/api/inbox?${params}`);
  },
  thread: (id) => request(`/api/inbox/${id}`),
  replyToThread: (id, draft) =>
    request(`/api/inbox/${id}/reply`, { method: 'POST', body: JSON.stringify({ draft }) }),
  closeThread: (id) => request(`/api/inbox/${id}/close`, { method: 'POST' }),
  // Whether the CRM desk may answer a buyer without anybody reading it, per
  // channel. The only switch in the app that lets something out ungated, so
  // the route behind it is owner-only.
  // The Secretary desk's book. Nothing here is outbound, so there is no
  // publish, no approval and no dispatch — writing it is the whole action.
  notes: (businessId, { kind = 'all', q: term } = {}) => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (kind && kind !== 'all') params.set('kind', kind);
    if (term) params.set('q', term);
    return request(`/api/notes?${params}`);
  },
  writeNote: (body) =>
    request('/api/notes', { method: 'POST', body: JSON.stringify(body) }),
  editNote: (id, body) =>
    request(`/api/notes/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  deleteNote: (id) => request(`/api/notes/${id}`, { method: 'DELETE' }),
  // The server room: what each desk has learnt, and what checkout hands it
  // at the start of every run. Not outbound — a memory is read into a
  // prompt, never sent — so there is no publish and no approval here either.
  memory: (businessId, { agentId, kind = 'all', q: term } = {}) => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (agentId) params.set('agent_id', agentId);
    if (kind && kind !== 'all') params.set('kind', kind);
    if (term) params.set('q', term);
    return request(`/api/memory?${params}`);
  },
  teach: (body) =>
    request('/api/memory', { method: 'POST', body: JSON.stringify(body) }),
  editMemory: (id, body) =>
    request(`/api/memory/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  forget: (id) => request(`/api/memory/${id}`, { method: 'DELETE' }),

  replyRules: (businessId) => request(`/api/reply-rules${scope(businessId)}`),
  setReplyRule: (id, body) =>
    request(`/api/reply-rules/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  // Sales.
  orders: (businessId, { status, accountId, source } = {}) => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (status && status !== 'all') params.set('status', status);
    if (accountId) params.set('account_id', accountId);
    if (source && source !== 'all') params.set('source', source);
    return request(`/api/orders?${params}`);
  },
  moveOrder: (id, status) =>
    request(`/api/orders/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  chaseOrder: (id) => request(`/api/orders/${id}/chase`, { method: 'POST' }),

  // The money.
  payments: (businessId) => request(`/api/payments${scope(businessId)}`),
  payouts: (businessId) => request(`/api/payouts${scope(businessId)}`),
  paymentRules: (businessId) => request(`/api/payment-rules${scope(businessId)}`),
  editPaymentRule: (id, body) =>
    request(`/api/payment-rules/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),

  // Live selling.
  live: (businessId, status = 'all') => {
    const params = new URLSearchParams();
    if (businessId && businessId !== 'all') params.set('business_id', businessId);
    if (status && status !== 'all') params.set('status', status);
    return request(`/api/live?${params}`);
  },
  liveSession: (id) => request(`/api/live/${id}`),
  bookLive: (body) => request('/api/live', { method: 'POST', body: JSON.stringify(body) }),
  fillBasket: (id, items) =>
    request(`/api/live/${id}/basket`, { method: 'POST', body: JSON.stringify({ items }) }),
  // The seller is live on the platform; tell the app which room is theirs so
  // the orders viewers place in it come back here by themselves.
  goLive: (id, room) =>
    request(`/api/live/${id}/go-live`, {
      method: 'POST', body: JSON.stringify({ external_id: room }),
    }),
  armLive: (id, replyTemplate) =>
    request(`/api/live/${id}/arm`, {
      method: 'POST',
      body: JSON.stringify(replyTemplate ? { reply_template: replyTemplate } : {}),
    }),
  pauseLive: (id, resume) =>
    request(`/api/live/${id}/pause`, { method: 'POST', body: JSON.stringify({ resume }) }),
  endLive: (id) => request(`/api/live/${id}/end`, { method: 'POST' }),

  platform: {
    resetRequests: (status = 'OPEN') =>
      request(`/api/platform/reset-requests?status=${status}`),
    approveReset: (id, note) => request(`/api/platform/reset-requests/${id}/approve`, {
      method: 'POST', body: JSON.stringify({ note }),
    }),
    rejectReset: (id, note) => request(`/api/platform/reset-requests/${id}/reject`, {
      method: 'POST', body: JSON.stringify({ note }),
    }),
    overview: () => request('/api/platform/overview'),
    addBusiness: (body) =>
      request('/api/platform/businesses', { method: 'POST', body: JSON.stringify(body) }),
    setActive: (id, isActive) =>
      request(`/api/platform/businesses/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_active: isActive }),
      }),
    // Opening a floor its owner closed. Only here: a closed floor is out of
    // its own people's scope, so the operator is the way back.
    restoreBusiness: (id) =>
      request(`/api/platform/businesses/${id}/restore`, { method: 'POST' }),
    users: () => request('/api/platform/users'),
    addUser: (body) =>
      request('/api/platform/users', { method: 'POST', body: JSON.stringify(body) }),
    // Taking access away. Each one ends the account's sessions and drops any
    // socket it is holding, so it stops at once rather than when the cookie
    // happens to expire — see `endAccess()` for why the socket needs saying.
    setAccess: (userId, businessId, role) =>
      request(`/api/platform/users/${userId}/access/${businessId}`, {
        method: 'PUT', body: JSON.stringify({ role }),
      }),
    revokeAccess: (userId, businessId) =>
      request(`/api/platform/users/${userId}/access/${businessId}`, { method: 'DELETE' }),
    setUserActive: (userId, isActive) =>
      request(`/api/platform/users/${userId}`, {
        method: 'PATCH', body: JSON.stringify({ is_active: isActive }),
      }),
    setSubscription: (businessId, body) =>
      request(`/api/platform/subscriptions/${businessId}`, {
        method: 'PATCH', body: JSON.stringify(body),
      }),
  },
  kill: (agentId, resume) =>
    request(`/api/agents/${agentId}/kill`, {
      method: 'POST',
      body: JSON.stringify({ resume }),
    }),
};
