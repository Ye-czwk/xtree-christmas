/* ============================================================
 * 照片审核存储（云版）：WorkBuddy 云数据库
 *   photos 表：{ id, created_at, uploader, message, status, img }
 *   status: pending(待审) / approved(已上树) / rejected(已拒绝)
 *   img 存压缩后的 dataURL（canvas ≤1080px JPEG0.82，200~350KB），
 *   不走云存储模块——存储要求登录用户，本页上传是免登录访客行为。
 * API 全部返回 Promise；index.html 与 admin.html 共用本模块。
 * ============================================================ */
window.XTreePhotoStore = (function () {
  const ENDPOINT = 'https://xtree-gesture.app.workbuddy.host';
  const PUBLISHABLE_KEY = 'wbpk_jcJTf3aKXTea46RjW57hLL_7k0Tyq6hhwq1tyAEVVPXoJziBMzpbIik';
  const MAX = 30;   // 展示/管理层的软上限提示（数据库无此限制）

  let _cloud = null;

  function ready() {
    if (_cloud) return Promise.resolve(_cloud);
    if (!window.WorkBuddyCloud) return Promise.reject(new Error('云 SDK 未加载，请检查网络后刷新'));
    _cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
      endpoint: ENDPOINT,
      publishableKey: PUBLISHABLE_KEY,
    });
    return Promise.resolve(_cloud);
  }

  // 行 → 前端条目
  function rowToItem(r) {
    return {
      id: r.id,
      ts: r.created_at ? new Date(r.created_at).getTime() : 0,
      dataUrl: r.img,
      uploader: r.uploader || '',
      message: r.message || '',
      status: r.status || 'pending',
    };
  }

  async function list() {
    const cloud = await ready();
    const { data, error } = await cloud.database
      .from('photos')
      .select('id, created_at, uploader, message, status, img')
      .order('created_at', { ascending: false });
    if (error) throw new Error(error.message || '读取照片失败');
    return (data || []).map(rowToItem);
  }

  async function approved() {
    const items = await list();
    return items.filter(p => p.status === 'approved');
  }

  async function addPending(dataUrl, uploader, message) {
    return insertPhoto(dataUrl, uploader, message, 'pending');
  }

  /* 直插入库（指定状态）：管理员批量导入用，导入即生效，无需再审核 */
  async function insertPhoto(dataUrl, uploader, message, status) {
    const cloud = await ready();
    const { data, error } = await cloud.database
      .from('photos')
      .insert({
        uploader: String(uploader || '').slice(0, 20) || null,
        message: String(message || '').slice(0, 60) || null,
        status: status === 'approved' ? 'approved' : 'pending',
        img: dataUrl,
      })
      .select();
    if (error) throw new Error(error.message || '提交失败');
    return { ok: true, item: data && data[0] ? rowToItem(data[0]) : null };
  }

  async function setStatus(id, status) {
    const cloud = await ready();
    const { data, error } = await cloud.database
      .from('photos')
      .update({ status })
      .eq('id', id)
      .select();
    if (error) throw new Error(error.message || '操作失败');
    if (!Array.isArray(data) || data.length === 0) throw new Error('记录不存在或无权操作');
    return { ok: true };
  }

  async function remove(id) {
    const cloud = await ready();
    const { data, error } = await cloud.database
      .from('photos')
      .delete()
      .eq('id', id)
      .select();
    if (error) throw new Error(error.message || '删除失败');
    if (!Array.isArray(data) || data.length === 0) throw new Error('记录不存在或无权操作');
    return { ok: true };
  }

  return { ready, list, approved, addPending, insertPhoto, setStatus, remove, MAX };
})();
