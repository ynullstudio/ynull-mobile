/* 미리보기 하네스 부트 (배포 대상 아님 — preview/ 폴더 안에서만 씀)
   브랜치의 실제 app.js / profit.js / bank.js / styles.css 를 그대로 돌리되,
   데이터 계층만 고정 스냅샷(window.__YPOS_PREVIEW__)으로 바꿔 끼웁니다.
   ?screen=profit | bank | miss  &y=스크롤 */
(function () {
  var fx = window.__YPOS_PREVIEW__;
  if (!fx) return;
  var real = fx.real;
  var params = new URLSearchParams(location.search);
  var screen = params.get('screen') || 'bank';
  var useMissing = params.get('miss') === '1';
  var ctx = useMissing ? fx.missing : real;

  /* ── 데이터 계층 교체 ─────────────────────────────────────── */
  data = function (key) {
    return Promise.resolve(key === 'partners' ? ctx.partners : []);
  };
  profitLoad = function () { return Promise.resolve(ctx); };
  bankRows = function () { return Promise.resolve(fx.bankTx || []); };
  bankCheckAccess = function () { return Promise.resolve(true); };
  profitOwnerCheck = function () { return Promise.resolve(true); };

  /* 상품 원가 저장만 받아 주는 최소 sb (실제 DB 아님 — 저장 성공 응답만 흉내)
     app.js 가 부팅하며 sb 를 새로 만드므로, 부팅 뒤에 다시 씌운다 */
  function patchSb() {
    if (!sb || sb.__preview) return;
    var realSb = sb;
    sb = {
      __preview: true,
      auth: realSb.auth,
      rpc: function () { return Promise.resolve({ data: true, error: null }); },
      from: function (table) {
        if (table !== 'products') return realSb.from(table);
        return {
          update: function (row) {
            return {
              eq: function (col, id) {
                return {
                  select: function () {
                    var cached = (state.data.products && state.data.products.rows) || [];
                    var p = cached.find(function (x) { return String(x.id) === String(id); });
                    if (p) p.cost = row.cost;
                    ctx.products.forEach(function (x) { if (String(x.id) === String(id)) x.cost = row.cost; });
                    return Promise.resolve({ data: [{ id: Number(id), cost: row.cost }], error: null });
                  },
                };
              },
            };
          },
        };
      },
    };
  }

  /* 설정: 카드값 1,200,000 수동 (실제 화면과 같은 값으로 맞춤) */
  profitSaveSettings({ cardManual: 1200000 });

  function boot() {
    patchSb();
    PROFIT_GATE.owner = true;
    PROFIT_GATE.checked = true;
    profitApplyOwnerUI(true);
    try { showApp({ user: { email: 'preview@ynull.local' } }); } catch (e) { document.title = 'ERR showApp: ' + e.message; }
    setTimeout(paint, 500);
  }

  function paint() {
    try {
      patchSb();
      /* 앱 화면 강제 (세션이 없는 미리보기라 로그인 화면이 덮어쓴다) */
      document.getElementById('boot').hidden = true;
      document.getElementById('login-view').hidden = true;
      document.getElementById('app-view').hidden = false;
      if (screen === 'profit') {
        switchTab('profit');
      } else {
        state.bankAccess = true;
        state.docsSegment = 'bank';
        switchTab('docs');
        if (screen === 'bank' || screen === 'miss') {
          var month = params.get('month');
          if (month) {
            setTimeout(function () {
              try {
                BANK_PROFIT_VIEW.month = month;
                BANK_PROFIT_VIEW.step = Number(params.get('step') || 1);
                renderBank(document.getElementById('view'), false);
              } catch (e) { document.title = 'ERR drill: ' + (e && e.message); }
            }, 600);
          }
        }
      }
      var y = Number(params.get('y') || 0);
      if (y) setTimeout(function () { document.scrollingElement.scrollTop = y; }, 500);
    } catch (e) {
      document.title = 'ERR paint: ' + (e && e.message);
    }
  }

  setTimeout(boot, 800);
  setTimeout(paint, 1800);
  setTimeout(paint, 3200);
})();
