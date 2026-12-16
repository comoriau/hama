# comoriauhama — 회원제 갠홈 (작업 메모)

주인(사용자)은 코딩을 모르는 한국어 사용자예요. 반말·친근한 말투로, 바꾼 내용은 쉬운 말로 짧게 설명해 주세요.

## 구조
- **GitHub Pages**: `https://nerdkomori.github.io/comoriauhama/` — 이 저장소의 `main` 브랜치가 바로 배포돼요 (1~2분).
- **Supabase** (`config.js`의 URL·publishable key): 회원, 내용(docs 표), 사진·영상(assets 버킷), 방명록.
  - 이 작업 환경에서는 Supabase에 **접속할 수 없어요** (네트워크 차단). DB를 바꿔야 하면 SQL을 만들어 주고 주인이 **SQL Editor에서 Run** 하게 안내해요.
  - `supabase/setup.sql`은 전체 설정의 최신본이에요. 새 SQL을 주면 여기에도 반영해요.
  - service_role/secret 키는 절대 받거나 다루지 않아요.
- `index.html` — 원래 Claude 아티팩트였던 홈 앱 (약 9400줄). `window.claude.use("db"|"user"|"assets"|"downloads")`를 쓰는 코드예요.
- `gate.js` — 그 `claude.use`를 Supabase로 바꿔 주는 층 + 로그인/가입(아이디·비번·필수 메모)/승인 대기/방명록(비밀글)/MEMBERS(수락·거절·비번 초기화·용량)/COMMENTS(새 코멘트 모아보기).
- 테마: 테마 1은 없앴고 테마 2(glass)만 써요. 테마 2 백업은 `theme2-backup` 브랜치. 테마 3은 주인이 레퍼런스를 주면 별도 테마로 추가할 예정.

## 규칙
- `gate.js`/`config.js`를 바꾸면 `index.html`의 `?v=` 숫자를 새로 올려요 (브라우저 캐시 때문).
- 권한: 주인(is_admin)만 수정. 승인 회원은 읽기 + 자기 코멘트(notes)·닉네임·방명록만. 서버 트리거 `guard_docs`가 막아요.
- 사진은 공개 저장소에 넣지 않아요 (공식 일러스트 등은 Supabase 잠금 버킷으로).
- 바꾸기 전에 가능하면 헤드리스 크롬 + 가짜 Supabase(목)로 화면을 확인하고, SQL은 로컬 Postgres에서 확인해요.
- 커밋 후 `git push origin main` 하면 반영돼요.
