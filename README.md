# comoriauhama

회원제 개인 홈.

- 디자인/코드: 이 저장소 (GitHub Pages로 공개)
- 내용(대사·캐릭터·로그·사진)·회원·방명록: Supabase (승인된 회원만 볼 수 있음)

## 파일
| 파일 | 하는 일 |
|---|---|
| `index.html` | 홈 화면 전체 |
| `gate.js` | 로그인 · 가입 신청 · 승인 대기 · 방명록 · 회원 관리 · 예전 데이터 가져오기 |
| `config.js` | Supabase 주소와 공개키 |
| `supabase/setup.sql` | Supabase SQL Editor에서 한 번 실행하는 설정문 |
| `lib/` | supabase-js, jszip |
| `fonts/` | Pretendard, Gowun Batang |

## 처음 설정
1. Supabase → SQL Editor → New query → `supabase/setup.sql` 전체를 붙여넣고 Run
2. Authentication → Sign In / Providers → Email → **Confirm email 끄기**
3. 홈 주소에서 **제일 먼저** 가입 신청 → 첫 번째 가입자가 자동으로 관리자(주인)
4. 위쪽 `MEMBERS` → `예전 홈 데이터 가져오기`로 옛 데이터 옮기기
