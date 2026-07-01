const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const axios = require('axios');
const cron = require('node-cron');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const app = express();

// --- ARA YAZILIMLAR (MIDDLEWARES) ---
app.use(cors()); 
app.use(express.json());
app.use(express.static(path.join(__dirname))); // HTML ve diğer statik dosyaları sunar

// --- ANA SAYFA ROTASI (Arayüzü Açacak Kısım) ---
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Veritabanı Bağlantı Havuzu (MySQL)
const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    port: process.env.DB_PORT || 3306,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// --- KULLANICI KAYIT (REGISTER) ---
app.post('/api/register', async (req, res) => {
    const { username, password } = req.body;

    if (!username || !password || password.length !== 4) {
        return res.status(400).json({ error: "Kullanıcı adı ve 4 haneli şifre zorunludur." });
    }

    try {
        const salt = await bcrypt.genSalt(10);
        const passwordHash = await bcrypt.hash(password, salt);

        await pool.query(
            'INSERT INTO users (username, password_hash) VALUES (?, ?)',
            [username, passwordHash]
        );

        res.status(201).json({ message: "Kayıt başarılı!" });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ error: "Bu kullanıcı adı zaten alınmış." });
        }
        console.error(err);
        res.status(500).json({ error: "Sunucu hatası." });
    }
});

// --- KULLANICI GİRİŞİ (LOGIN) ---
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;

    try {
        const [rows] = await pool.query('SELECT * FROM users WHERE username = ?', [username]);
        if (rows.length === 0) {
            return res.status(400).json({ error: "Kullanıcı adı veya şifre hatalı." });
        }

        const user = rows[0];
        const isMatch = await bcrypt.compare(password, user.password_hash);

        if (!isMatch) {
            return res.status(400).json({ error: "Kullanıcı adı veya şifre hatalı." });
        }

        res.json({ message: "Giriş başarılı!", userId: user.id, username: user.username });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Sunucu hatası." });
    }
});

// --- YENİ GRUP OLUŞTURMA ---
app.post('/api/leagues/create', async (req, res) => {
    const { league_name, created_by } = req.body;

    if (!league_name || !created_by) {
        return res.status(400).json({ error: "Grup adı ve kullanıcı bilgisi zorunludur." });
    }

    const generatedCode = Math.random().toString(36).substring(2, 8).toUpperCase();

    try {
        const [result] = await pool.query(
            'INSERT INTO leagues (league_name, invite_code, created_by) VALUES (?, ?, ?)',
            [league_name, generatedCode, created_by]
        );
        
        const newLeagueId = result.insertId;

        await pool.query(
            'INSERT INTO league_members (league_id, user_id, total_score) VALUES (?, ?, 0)',
            [newLeagueId, created_by]
        );

        res.status(201).json({ 
            message: "Grup başarıyla oluşturuldu!", 
            invite_code: generatedCode, 
            league_id: newLeagueId 
        });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Grup oluşturulurken bir hata meydana geldi." });
    }
});

// --- GRUBA KATILMA ---
app.post('/api/leagues/join', async (req, res) => {
    const { invite_code, user_id } = req.body;

    if (!invite_code || !user_id) {
        return res.status(400).json({ error: "Davet kodu ve kullanıcı bilgisi zorunludur." });
    }

    try {
        const [leagues] = await pool.query('SELECT id FROM leagues WHERE invite_code = ?', [invite_code]);
        if (leagues.length === 0) {
            return res.status(404).json({ error: "Geçersiz davet kodu! Grup bulunamadı." });
        }

        const leagueId = leagues[0].id;

        await pool.query(
            'INSERT INTO league_members (league_id, user_id, total_score) VALUES (?, ?, 0)',
            [leagueId, user_id]
        );

        res.json({ message: "Gruba başarıyla katıldınız!", league_id: leagueId });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ error: "Zaten bu gruptasınız!" });
        }
        console.error(err);
        res.status(500).json({ error: "Gruba katılırken bir hata meydana geldi." });
    }
});

// --- MAÇ TAHMİNİ KAYDETME ---
app.post('/api/predictions', async (req, res) => {
    const { user_id, match_id, predicted_a, predicted_b } = req.body;

    if (user_id === undefined || match_id === undefined || predicted_a === undefined || predicted_b === undefined) {
        return res.status(400).json({ error: "Eksik bilgi gönderdiniz." });
    }

    try {
        const [matches] = await pool.query('SELECT match_date FROM matches WHERE id = ?', [match_id]);
        if (matches.length === 0) {
            return res.status(404).json({ error: "Maç bulunamadı." });
        }

        const matchDate = new Date(matches[0].match_date);
        const now = new Date();

        if (now >= matchDate) {
            return res.status(400).json({ error: "Bu maç başladı veya bitti! Artık tahmin yapamazsınız." });
        }

        await pool.query(
            `INSERT INTO predictions (user_id, match_id, predicted_a, predicted_b) 
             VALUES (?, ?, ?, ?) 
             ON DUPLICATE KEY UPDATE predicted_a = ?, predicted_b = ?`,
            [user_id, match_id, predicted_a, predicted_b, predicted_a, predicted_b]
        );

        res.json({ message: "Tahmininiz başarıyla kaydedildi!" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Tahmin kaydedilirken bir hata oluştu." });
    }
});

// --- GRUP İÇİ PUAN DURUMU SIRALAMASI ---
app.get('/api/leagues/:leagueId/leaderboard', async (req, res) => {
    const { leagueId } = req.params;

    try {
        const [rows] = await pool.query(
            `SELECT u.username, lm.total_score 
             FROM league_members lm
             JOIN users u ON lm.user_id = u.id
             WHERE lm.league_id = ? 
             ORDER BY lm.total_score DESC`,
            [leagueId]
        );

        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Sıralama getirilirken bir hata oluştu." });
    }
});

// --- TÜM MAÇLARI VE KULLANICININ YAPTIĞI TAHMİNLERİ GETİRME ---
app.get('/api/matches-with-predictions/:userId', async (req, res) => {
    const { userId } = req.params;

    try {
        // Sol dış birleşim (LEFT JOIN) kullanarak tüm maçları ve eğer varsa bu kullanıcının o maça yaptığı tahmini birlikte çekiyoruz
        const [rows] = await pool.query(
            `SELECT m.id, m.team_a, m.team_b, m.match_date, m.is_finished, m.score_a, m.score_b,
                    p.predicted_a, p.predicted_b
             FROM matches m
             LEFT JOIN predictions p ON m.id = p.match_id AND p.user_id = ?
             ORDER BY m.match_date ASC`,
            [userId]
        );

        res.json(rows);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Maçlar getirilirken bir hata oluştu." });
    }
});

// --- ADMIN: MANUEL YENİ MAÇ EKLEME ---
app.post('/api/admin/add-match', async (req, res) => {
    const { team_a, team_b, match_date } = req.body;
    
    // Rastgele benzersiz bir api_match_id üretiyoruz (elle eklendiğini belirtmek için)
    const randomApiId = Math.floor(Math.random() * 900000) + 100000;

    try {
        await pool.query(
            `INSERT INTO matches (api_match_id, team_a, team_b, match_date, is_finished) 
             VALUES (?, ?, ?, ?, 0)`,
            [randomApiId, team_a, team_b, match_date]
        );
        res.status(201).json({ message: "Maç başarıyla fikstüre eklendi!" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Maç eklenirken veritabanı hatası oluştu." });
    }
});

// --- ADMIN: MAÇ SONUCUNU GİRME VE MAÇI BİTİRME ---
app.post('/api/admin/finish-match', async (req, res) => {
    const { match_id, score_a, score_b } = req.body;

    try {
        // 1. Maçın skorunu güncelle ve bitti olarak işaretle
        await pool.query(
            `UPDATE matches SET score_a = ?, score_b = ?, is_finished = 1 WHERE id = ?`,
            [score_a, score_b, match_id]
        );

        // 2. KULLANICI PUANLARINI HESAPLAMA SİHRİ:
        // Tam skoru doğru tahmin edene 3 puan, sadece kazananı bilene 1 puan verelim
        const [predictions] = await pool.query(`SELECT * FROM predictions WHERE match_id = ?`, [match_id]);

        for (const pred of predictions) {
            let pointsEarned = 0;

            // Tam isabet skor tahmini (Örn: Maç 2-1 bitti, tahmin de 2-1) -> 3 Puan
            if (pred.predicted_a === score_a && pred.predicted_b === score_b) {
                pointsEarned = 3;
            } 
            // Maç sonucunu doğru bilme (Örn: Maç 3-0 bitti, tahmin 1-0 yani Ev sahibi kazanır dedi) -> 1 Puan
            else if ((score_a > score_b && pred.predicted_a > pred.predicted_b) ||
                     (score_a < score_b && pred.predicted_a < pred.predicted_b) ||
                     (score_a === score_b && pred.predicted_a === pred.predicted_b)) {
                pointsEarned = 1;
            }

            if (pointsEarned > 0) {
                // Kullanıcının katıldığı tüm liglerdeki puanını güncelle
                await pool.query(
                    `UPDATE league_members SET total_score = total_score + ? WHERE user_id = ?`,
                    [pointsEarned, pred.user_id]
                );
            }
        }

        res.json({ message: "Maç başarıyla sonuçlandırıldı ve puanlar dağıtıldı!" });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Maç kapatılırken hata oluştu." });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Sunucu ${PORT} portunda çalışıyor...`));